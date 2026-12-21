// PDF markup working copies against a fake DWS Viewer API. Every test
// gets its own fake and its own provider name, so the working-copy cap, the document cap and the
// fake's counters are never shared between tests.
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { idToUuid, newId } from "../src/ids.js";
import {
  addVersion,
  type CoreDeps,
  type DataClass,
  DwsViewerClient,
  deleteItem,
  discardWorkingCopy,
  ForbiddenError,
  getWorkingCopyStatus,
  InvalidError,
  instantStateSha256,
  listItemAuditEvents,
  listVersions,
  maintainWorkingCopies,
  NotFoundError,
  openViewerDocument,
  openWorkingCopy,
  publishItem,
  purgeEndedWorkingCopies,
  purgeViewerDocuments,
  readVersionBytes,
  reconcileViewerDocuments,
  rekeyWorkingCopies,
  removeGrant,
  restoreVersion,
  type StoredBlob,
  saveWorkingCopy,
  setGrant,
  setLinkMode,
  sweepWorkingCopyRekeys,
  type UserPrincipal,
  ViewerNotAllowedError,
  ViewerProviderError,
  WORKING_COPY_SAVE_DEADLINE_MS,
  WORKING_COPY_SAVE_LEASE_MS,
  WorkingCopyConflictError,
  type WorkingCopyStore,
  waitForBackgroundRekeys,
  waitForSettlingUploads,
} from "../src/index.js";
import { documentsOverCap } from "../src/services/viewer-documents.js";
import { type FakeDws, startFakeDws } from "./fake-dws.js";
import {
  bytes,
  createTestDatabase,
  interceptQueries,
  makeOrg,
  memoryDeps,
  text,
  useTestDatabase,
} from "./helpers.js";

const t = useTestDatabase();
const fakes: FakeDws[] = [];
afterAll(async () => {
  await Promise.all(fakes.map((f) => f.stop()));
});

const silent = () => {};
const SESSION_TTL_MS = 3_600_000;
const pdf = (n: string) => bytes(`%PDF-1.7\n% ${n}\n%%EOF\n`);

/** A fake DWS, a client on it, and a store with a provider name of its own. */
async function env(opts: { maxDocuments?: number; maxWorkingCopies?: number } = {}) {
  const fake = await startFakeDws();
  fakes.push(fake);
  const client = new DwsViewerClient({ apiKey: fake.apiKey, baseUrl: fake.url, timeoutMs: 5_000 });
  const provider = `wc${randomBytes(4).toString("hex")}`;
  const store: WorkingCopyStore = {
    provider,
    upload: (b, m) => client.upload(b, m),
    delete: (id) => client.delete(id),
    list: () => client.list(),
    exportPdf: (id, o) => client.exportPdf(id, o),
    instantJson: (id, o) => client.instantJson(id, o),
  };
  const maxDocuments = opts.maxDocuments ?? 100;
  const deps: CoreDeps = {
    ...memoryDeps(t.db),
    viewerStore: store,
    viewerLimits: { maxDocuments, sessionTtlMs: SESSION_TTL_MS },
  };
  const sessions: { externalId: string; role: string }[] = [];
  const edit = (
    who: UserPrincipal,
    itemId: string,
    o: {
      recheck?: boolean;
      renewal?: { sessionRef: string; workingCopyId?: string };
      /** Other deps for this call (a test that wraps the database). */
      deps?: CoreDeps;
      dataClasses?: readonly DataClass[];
      waitMs?: number;
      pollMs?: number;
      leaseMs?: number;
      store?: WorkingCopyStore;
      duringSession?: () => Promise<void>;
      log?: (line: string) => void;
      error?: (line: string) => void;
    } = {},
  ) =>
    openWorkingCopy(o.deps ?? deps, who, itemId, {
      store: o.store ?? store,
      maxDocuments,
      maxWorkingCopies: opts.maxWorkingCopies ?? 2,
      sessionTtlMs: SESSION_TTL_MS,
      dataClasses: o.dataClasses ?? ["working", "confidential"],
      log: o.log ?? silent,
      error: o.error ?? silent,
      pollMs: o.pollMs ?? 20,
      ...(o.waitMs !== undefined ? { waitMs: o.waitMs } : {}),
      ...(o.leaseMs !== undefined ? { leaseMs: o.leaseMs } : {}),
      ...(o.recheck ? { recheck: true } : {}),
      ...(o.renewal ? { renewal: o.renewal } : {}),
      accept: (item) => {
        if (item.kind !== "pdf") throw new Error("not a pdf");
      },
      session: async (externalId, role) => {
        await o.duringSession?.();
        sessions.push({ externalId, role });
        return { token: `token-for-${externalId}` };
      },
      auditDetail: () => ({ provider: "dws" }),
    });
  const save = (who: UserPrincipal, itemId: string, workingCopyId: string, over?: string) =>
    saveWorkingCopy(
      deps,
      who,
      itemId,
      { workingCopyId, ...(over ? { overVersionId: over } : {}) },
      { store, log: silent },
    );
  const view = (who: UserPrincipal, itemId: string, versionId: string | null = null) =>
    openViewerDocument(deps, who, itemId, versionId, {
      store,
      maxDocuments,
      protectOpenedWithinMs: SESSION_TTL_MS,
      dataClasses: ["working", "confidential"],
      log: silent,
      session: async (externalId) => externalId,
    });
  const maintain = () =>
    maintainWorkingCopies(deps, {
      store,
      maxDocuments,
      sessionTtlMs: SESSION_TTL_MS,
      log: silent,
      error: silent,
    });
  return { fake, client, store, provider, deps, edit, save, view, maintain, sessions };
}

async function publishPdf(deps: CoreDeps, who: UserPrincipal, title: string) {
  return publishItem(deps, who, { kind: "pdf", title, bytes: pdf(title), mediaType: "application/pdf" });
}

const rows = (itemId: string) =>
  t.handle.sql<
    {
      id: string;
      state: string;
      external_id: string | null;
      base_version_id: string;
      end_reason: string | null;
      rekey_requested_at: Date | null;
      ended_at: Date | null;
    }[]
  >`SELECT id, state, external_id, base_version_id, end_reason, rekey_requested_at, ended_at
    FROM pdf_working_copies WHERE item_id = ${itemId} ORDER BY created_at, id`;

/** Asks for the item's working copy to be re-keyed, as a sharing change does, and returns its ids. */
async function requestRekey(itemId: string): Promise<string[]> {
  const r = await t.handle.sql<{ id: string }[]>`
    UPDATE pdf_working_copies SET rekey_requested_at = now()
    WHERE item_id = ${itemId} AND end_requested_at IS NULL AND state = 'ready' RETURNING id`;
  return r.map((x) => x.id);
}

/** A create whose uploader died: a creating row whose lease ran out a minute ago. Returns its id. */
async function abandonedCreate(provider: string, itemId: string): Promise<string> {
  const id = newId("workingCopy");
  await t.handle.sql`
    INSERT INTO pdf_working_copies (id, org_id, item_id, provider, state, base_version_id, lease_id, lease_until, lease_purpose)
    SELECT ${id}::uuid, org_id, id, ${provider}, 'creating', current_version_id, 'gone', now() - interval '1 minute', 'create'
    FROM items WHERE id = ${itemId}`;
  return id;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A create whose uploader is still at work: a creating row whose lease runs `ms` longer. */
async function createInFlight(provider: string, itemId: string, ms: number): Promise<string> {
  const id = newId("workingCopy");
  await t.handle.sql`
    INSERT INTO pdf_working_copies (id, org_id, item_id, provider, state, base_version_id, lease_id, lease_until, lease_purpose)
    SELECT ${id}::uuid, org_id, id, ${provider}, 'creating', current_version_id, 'still-uploading',
           now() + ${ms} * interval '1 millisecond', 'create'
    FROM items WHERE id = ${itemId}`;
  return id;
}

/** Rows of the provider that are not ended or asked to end: at most maxWorkingCopies of them. */
const liveCopies = async (provider: string) => {
  const [r] = await t.handle.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pdf_working_copies
    WHERE provider = ${provider} AND end_requested_at IS NULL`;
  return r?.n ?? 0;
};

/**
 * The next `listings` listings (every one, by default) leave this document out, with a
 * document_count that agrees, so each is complete and simply lacks it. One page each: these
 * tests store far fewer documents than a page holds.
 */
function omitFromListings(fake: FakeDws, externalId: string, listings = Number.POSITIVE_INFINITY) {
  let left = listings;
  fake.onListPage = (page) => {
    if (left <= 0) return undefined;
    left--;
    const data = page.data.filter((d) => d.id !== externalId);
    return { ...page, data, document_count: data.length };
  };
}

/** As a save or a re-key in flight does: holds the copy's lease for a minute. */
const holdLease = (id: string, purpose: "save" | "rekey") =>
  t.handle.sql`UPDATE pdf_working_copies
    SET lease_id = ${randomUUID()}, lease_until = now() + interval '1 minute', lease_purpose = ${purpose}
    WHERE id = ${id}`;

const ends = async (deps: CoreDeps, who: UserPrincipal, itemId: string) =>
  (await listItemAuditEvents(deps, who, itemId)).entries.filter((x) => x.action === "working_copy.end");

/** Makes a copy look idle: no session for well over the session lifetime. */
const age = (id: string) =>
  t.handle.sql`UPDATE pdf_working_copies
    SET last_session_at = now() - interval '3 hours', ready_at = now() - interval '3 hours'
    WHERE id = ${id}`;

const editorOf = async (deps: CoreDeps, owner: UserPrincipal, itemId: string, who: UserPrincipal) =>
  setGrant(deps, owner, itemId, { principalType: "user", principalId: who.userId, role: "editor" });

/**
 * Makes the `working_copy.end` audit insert fail for these items (a test-only trigger): the
 * audit boundary of an end. Returns the function that lets them through again.
 */
async function failEndAuditFor(itemIds: string[]): Promise<() => Promise<void>> {
  await t.handle.sql.unsafe(`CREATE TABLE IF NOT EXISTS test_fail_end_audit (item_id uuid PRIMARY KEY)`);
  await t.handle.sql.unsafe(`CREATE OR REPLACE FUNCTION test_fail_end_audit() RETURNS trigger AS $$
    BEGIN
      IF NEW.action = 'working_copy.end' AND EXISTS (SELECT 1 FROM test_fail_end_audit f WHERE f.item_id = NEW.item_id) THEN
        RAISE EXCEPTION 'test: the working_copy.end audit insert fails';
      END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql`);
  await t.handle.sql.unsafe(`DROP TRIGGER IF EXISTS test_fail_end_audit ON audit_events`);
  await t.handle.sql.unsafe(
    `CREATE TRIGGER test_fail_end_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION test_fail_end_audit()`,
  );
  for (const id of itemIds)
    await t.handle.sql`INSERT INTO test_fail_end_audit (item_id) VALUES (${id}) ON CONFLICT DO NOTHING`;
  return async () => {
    for (const id of itemIds) await t.handle.sql`DELETE FROM test_fail_end_audit WHERE item_id = ${id}`;
  };
}

describe("opening the editor", () => {
  it("creates one working copy from the current version, shared by every editor, and audits item.edit after the session", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item, version } = await publishPdf(e.deps, w.alice, "shared");
    await editorOf(e.deps, w.alice, item.id, w.bob);

    const a = await e.edit(w.alice, item.id);
    const b = await e.edit(w.bob, item.id);
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.workingCopy.id).toBe(a.workingCopy.id);
    expect(a.workingCopy).toMatchObject({
      baseVersionId: version.id,
      baseVersionNumber: 1,
      currentVersionId: version.id,
      stale: false,
      saves: 0,
    });
    expect(e.fake.uploads).toBe(1);
    // The session gets the role of the second read: owner for alice, editor for bob.
    expect(e.sessions.map((s) => s.role)).toEqual(["owner", "editor"]);
    expect(new Set(e.sessions.map((s) => s.externalId)).size).toBe(1);

    const audit = await listItemAuditEvents(e.deps, w.alice, item.id);
    const edits = audit.entries.filter((x) => x.action === "item.edit");
    expect(edits.map((x) => [x.outcome, x.detail.created, x.detail.workingCopyId])).toEqual([
      ["allowed", false, a.workingCopy.id],
      ["allowed", true, a.workingCopy.id],
    ]);
    for (const x of edits) expect(JSON.stringify(x.detail)).not.toContain("token-for-");
  });

  it("refuses viewers, commenters, people without access, agents and other data classes, and uploads nothing", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "vic", "cora", "mallory"]);
    const { item } = await publishPdf(e.deps, w.alice, "closed");
    await setGrant(e.deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.vic.userId,
      role: "viewer",
    });
    await setGrant(e.deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.cora.userId,
      role: "commenter",
    });
    await expect(e.edit(w.vic, item.id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(e.edit(w.cora, item.id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(e.edit(w.mallory, item.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(e.edit(w.alice, item.id, { dataClasses: ["working"] })).resolves.toBeDefined();
    await t.handle.sql`UPDATE items SET data_class = 'confidential' WHERE id = ${item.id}`;
    const uploads = e.fake.uploads;
    await expect(e.edit(w.alice, item.id, { dataClasses: ["working"] })).rejects.toBeInstanceOf(
      ViewerNotAllowedError,
    );
    expect(e.fake.uploads).toBe(uploads);

    const audit = await listItemAuditEvents(e.deps, w.alice, item.id);
    const denied = audit.entries.filter((x) => x.action === "item.edit" && x.outcome === "denied");
    expect(denied.map((x) => x.reason).sort()).toEqual(
      ["insufficient_role", "insufficient_role", "no_access", "viewer_data_class"].sort(),
    );
  });

  it("refuses a person demoted to viewer while the copy was being uploaded: the role is read again before the session", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item } = await publishPdf(e.deps, w.alice, "demoted");
    await editorOf(e.deps, w.alice, item.id, w.bob);
    let demoted = false;
    const store: WorkingCopyStore = {
      ...e.store,
      upload: async (bytes, mediaType) => {
        await setGrant(e.deps, w.alice, item.id, {
          principalType: "user",
          principalId: w.bob.userId,
          role: "viewer",
        });
        demoted = true;
        return e.store.upload(bytes, mediaType);
      },
    };
    const opening = e.edit(w.bob, item.id, { store });
    await expect(opening).rejects.toBeInstanceOf(ForbiddenError);
    expect(demoted).toBe(true);
    expect(e.sessions).toEqual([]);
  });

  it("two opens at once upload once", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item } = await publishPdf(e.deps, w.alice, "race");
    await editorOf(e.deps, w.alice, item.id, w.bob);
    e.fake.uploadDelayMs = 200;
    const [a, b] = await Promise.all([e.edit(w.alice, item.id), e.edit(w.bob, item.id)]);
    expect(a.workingCopy.id).toBe(b.workingCopy.id);
    expect(e.fake.uploads).toBe(1);
  });

  it("at most maxWorkingCopies items have one, and a working copy is never evicted to make room for cached copies", async () => {
    const e = await env({ maxDocuments: 2, maxWorkingCopies: 1 });
    const w = await makeOrg(t.db, ["alice"]);
    const one = await publishPdf(e.deps, w.alice, "one");
    const two = await publishPdf(e.deps, w.alice, "two");
    const three = await publishPdf(e.deps, w.alice, "three");
    const opened = await e.edit(w.alice, one.item.id);
    await expect(e.edit(w.alice, two.item.id)).rejects.toMatchObject({ reason: "limit" });

    // Cap 2: the working copy and one cached copy fill it. A cached copy opened long ago is
    // evicted for the next one; the working copy stays.
    await e.view(w.alice, two.item.id);
    await t.handle.sql`UPDATE viewer_documents SET last_opened_at = now() - interval '3 hours'
      WHERE item_id = ${two.item.id}`;
    await e.view(w.alice, three.item.id);
    const [wc] = await rows(one.item.id);
    expect(wc?.state).toBe("ready");
    expect(e.fake.documents.has(wc?.external_id as string)).toBe(true);
    expect(e.fake.documents.size).toBe(2);
    expect(opened.workingCopy.id).toBe(wc?.id);
  });

  it("taking over an abandoned create counts against maxWorkingCopies: with the cap full the open is refused and the row ends (review of #25)", async () => {
    const e = await env({ maxWorkingCopies: 2 });
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "abandoned at the cap");
    const b = await publishPdf(e.deps, w.alice, "cap fill b");
    const c = await publishPdf(e.deps, w.alice, "cap fill c");
    const abandoned = await abandonedCreate(e.provider, a.item.id);
    // An expired create holds no place, so two other items fill the cap meanwhile.
    const opened = await e.edit(w.alice, b.item.id);
    await e.edit(w.alice, c.item.id);

    await expect(e.edit(w.alice, a.item.id)).rejects.toMatchObject({ reason: "limit" });
    expect(await liveCopies(e.provider)).toBe(2);
    expect(await rows(a.item.id)).toEqual([
      expect.objectContaining({ id: abandoned, state: "ended", end_reason: "create_abandoned" }),
    ]);
    expect(e.fake.uploads).toBe(2);

    // With a place free again, the item gets a fresh copy of its own.
    await discardWorkingCopy(e.deps, w.alice, b.item.id, opened.workingCopy.id, { store: e.store });
    const fresh = await e.edit(w.alice, a.item.id);
    expect(fresh.created).toBe(true);
    expect(fresh.workingCopy.id).not.toBe(abandoned);
    expect(await liveCopies(e.provider)).toBe(2);
  });

  it("an abandoned create under the cap is taken over once when two editors open at once", async () => {
    const e = await env({ maxWorkingCopies: 2 });
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item } = await publishPdf(e.deps, w.alice, "abandoned, taken over");
    await editorOf(e.deps, w.alice, item.id, w.bob);
    const abandoned = await abandonedCreate(e.provider, item.id);
    e.fake.uploadDelayMs = 200;
    const [x, y] = await Promise.all([e.edit(w.alice, item.id), e.edit(w.bob, item.id)]);
    expect([x.workingCopy.id, y.workingCopy.id]).toEqual([abandoned, abandoned]);
    expect([x.created, y.created].sort()).toEqual([false, true]);
    expect(e.fake.uploads).toBe(1);
    expect(await liveCopies(e.provider)).toBe(1);
  });

  it("an uploader that finishes after its create lease ran out does not put the hub over the cap: its upload is deleted (review of #25)", async () => {
    const e = await env({ maxWorkingCopies: 1 });
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "late uploader");
    const b = await publishPdf(e.deps, w.alice, "took the free place");
    let opened: Awaited<ReturnType<typeof e.edit>> | null = null;
    // A stalled uploader (O3: a live one keeps its lease): while A's upload is
    // in flight its lease runs out, and B takes the only place. No sleeps.
    const store: WorkingCopyStore = {
      ...e.store,
      upload: async (bytes, mediaType) => {
        const id = await e.store.upload(bytes, mediaType);
        await t.handle.sql`UPDATE pdf_working_copies SET lease_until = now() - interval '1 second'
          WHERE item_id = ${a.item.id} AND state = 'creating'`;
        opened = await e.edit(w.alice, b.item.id);
        return id;
      },
    };
    const late = e.edit(w.alice, a.item.id, { store });
    await expect(late).rejects.toMatchObject({ reason: "limit" });
    expect(await liveCopies(e.provider)).toBe(1);
    expect((await rows(a.item.id)).map((r) => [r.state, r.end_reason])).toEqual([
      ["ended", "create_abandoned"],
    ]);
    const [bRow] = await rows(b.item.id);
    expect(bRow?.id).toBe((opened as Awaited<ReturnType<typeof e.edit>> | null)?.workingCopy.id);
    expect([...e.fake.documents.keys()]).toEqual([bRow?.external_id]);
  });

  it("a stalled create whose renewals resume after its lease ran out is not brought back: another item took the place, so it is abandoned (fix2-create-audit, O3, review round 1)", async () => {
    const e = await env({ maxWorkingCopies: 1 });
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "stalled, then resumed");
    const b = await publishPdf(e.deps, w.alice, "took the place meanwhile");
    // A's renewals are held back (a stalled uploader), then let through again.
    let renewals: "held" | "through" = "held";
    let tried = 0;
    const db = interceptQueries(e.deps.db, (text, run) => {
      if (/UPDATE pdf_working_copies SET lease_until =/.test(text)) {
        if (renewals === "held") return Promise.reject(new Error("test: the renewal is held back"));
        tried++;
      }
      return run();
    });
    const store: WorkingCopyStore = {
      ...e.store,
      upload: async (bytes, mediaType) => {
        const id = await e.store.upload(bytes, mediaType);
        await t.handle.sql`UPDATE pdf_working_copies SET lease_until = now() - interval '1 second'
          WHERE item_id = ${a.item.id} AND state = 'creating'`;
        await e.edit(w.alice, b.item.id);
        renewals = "through";
        // At least one renewal of A's lease is tried after B took the place.
        await expect.poll(() => tried, { timeout: 3_000, interval: 20 }).toBeGreaterThan(0);
        return id;
      },
    };
    const late = e.edit(w.alice, a.item.id, { store, leaseMs: 300, deps: { ...e.deps, db } });
    await expect(late).rejects.toMatchObject({ reason: "limit" });
    expect(await liveCopies(e.provider)).toBe(1);
    expect((await rows(a.item.id)).map((r) => [r.state, r.end_reason])).toEqual([
      ["ended", "create_abandoned"],
    ]);
  });

  it("a create whose lease runs out while its final transaction waits for its item is counted once: with room for it, it is recorded (fix2-create-audit, O3, review round 1)", async () => {
    const e = await env({ maxDocuments: 2, maxWorkingCopies: 1 });
    const w = await makeOrg(t.db, ["alice"]);
    const cached = await publishPdf(e.deps, w.alice, "cached, takes one document");
    const a = await publishPdf(e.deps, w.alice, "late by the lock wait");
    await e.view(w.alice, cached.item.id);
    let sharing: Promise<unknown> = Promise.resolve("not started");
    let reads = 0;
    const store: WorkingCopyStore = {
      ...e.store,
      instantJson: async (id) => {
        const json = await e.store.instantJson(id);
        if (++reads > 1) return json;
        let locked: () => void = () => {};
        const isLocked = new Promise<void>((r) => {
          locked = r;
        });
        sharing = t.handle.sql
          .begin(async (tx) => {
            await tx`SELECT 1 FROM items WHERE id = ${a.item.id} FOR UPDATE`;
            const [me] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
            locked();
            for (let i = 0; ; i++) {
              const [r] = await t.handle.sql<{ n: number }[]>`SELECT count(*)::int AS n
                FROM pg_stat_activity WHERE ${me?.pid ?? 0}::int = ANY(pg_blocking_pids(pid))`;
              if ((r?.n ?? 0) > 0) break;
              if (i > 1000) throw new Error("A's final transaction never waited for the item");
              await new Promise((r) => setImmediate(r));
            }
            // A's final transaction has started and waits: its lease runs out now, after that
            // transaction's now() and before its clock_timestamp() check.
            await t.handle.sql`UPDATE pdf_working_copies SET lease_until = clock_timestamp()
              WHERE item_id = ${a.item.id} AND state = 'creating'`;
          })
          .then(
            () => "committed",
            (err: unknown) => err,
          );
        await isLocked;
        return json;
      },
    };
    const result = await e.edit(w.alice, a.item.id, { store }).catch((err: unknown) => err);
    expect(await sharing).toBe("committed");
    // The cached copy and this one: two documents, the cap. Not counted twice, so not abandoned.
    expect(result).toMatchObject({ created: true });
    expect((await rows(a.item.id)).map((r) => [r.state, r.end_reason])).toEqual([["ready", null]]);
  });

  it("a create whose upload a reconciliation already listed as unknown counts it once, and an abandoned one's unknown entry goes (fix2-create-audit, O3, review round 1)", async () => {
    const e = await env({ maxDocuments: 2, maxWorkingCopies: 1 });
    const w = await makeOrg(t.db, ["alice"]);
    const cached = await publishPdf(e.deps, w.alice, "cached, one document");
    const a = await publishPdf(e.deps, w.alice, "listed as unknown before its row knew it");
    await e.view(w.alice, cached.item.id);
    let reads = 0;
    const listedThenLate = (fillCap: boolean): WorkingCopyStore => ({
      ...e.store,
      instantJson: async (id) => {
        const json = await e.store.instantJson(id);
        if (++reads > 1) return json;
        // The lease runs out (and, to fill the cap, another document takes the last place while
        // this create's lease no longer counts it); then a reconciliation lists the upload as
        // unknown before the create records it.
        await t.handle.sql`UPDATE pdf_working_copies SET lease_until = now() - interval '1 second'
          WHERE item_id IN (SELECT id FROM items WHERE title LIKE 'listed as unknown%' OR title LIKE 'no room%')
            AND state = 'creating'`;
        if (fillCap) await e.view(w.alice, other.item.id);
        await t.handle.sql`INSERT INTO viewer_unknown_documents (provider, external_id, last_seen_at)
          VALUES (${e.provider}, ${id}, now())`;
        return json;
      },
    });
    const other = await publishPdf(e.deps, w.alice, "no room, takes the second document");
    // Room for it: the cached copy and its own upload (counted once, as unknown).
    await expect(e.edit(w.alice, a.item.id, { store: listedThenLate(false) })).resolves.toMatchObject({
      created: true,
    });
    const [recorded] = await rows(a.item.id);
    const [known] = await t.handle.sql<{ gone: boolean }[]>`
      SELECT gone_at IS NOT NULL AS gone FROM viewer_unknown_documents
      WHERE provider = ${e.provider} AND external_id = ${recorded?.external_id as string}`;
    expect(known?.gone, "a recorded create's unknown entry is gone: its row knows it").toBe(true);
    // No room: abandoned, and its unknown entry no longer counts.
    await discardWorkingCopy(e.deps, w.alice, a.item.id, (await rows(a.item.id))[0]?.id as string, {
      store: e.store,
    });
    reads = 0;
    const c = await publishPdf(e.deps, w.alice, "no room for this one");
    await expect(e.edit(w.alice, c.item.id, { store: listedThenLate(true) })).rejects.toBeDefined();
    const [abandoned] = await rows(c.item.id);
    expect(abandoned).toMatchObject({ end_reason: "create_abandoned" });
    const [entry] = await t.handle.sql<{ gone: boolean }[]>`
      SELECT gone_at IS NOT NULL AS gone FROM viewer_unknown_documents
      WHERE provider = ${e.provider} AND external_id = ${abandoned?.external_id as string}`;
    expect(entry?.gone, "its unknown entry is gone: the row knows it").toBe(true);
  });

  it("a late create's count holds when a reconciliation clears its unknown entry during the check: over the document cap, it is abandoned (fix2-create-audit, O3, review round 2)", async () => {
    const e = await env({ maxDocuments: 2, maxWorkingCopies: 2 });
    const w = await makeOrg(t.db, ["alice"]);
    const cached = await publishPdf(e.deps, w.alice, "cached, one document");
    const other = await publishPdf(e.deps, w.alice, "takes the second document while the lease is out");
    const a = await publishPdf(e.deps, w.alice, "late, listed as unknown, then cleared");
    await e.view(w.alice, cached.item.id);
    let upload = "";
    let cleared = false;
    // A reconciliation completes just before the final transaction counts unknown documents: it
    // marks the upload's entry gone (another statement, another snapshot).
    const db = interceptQueries(e.deps.db, async (text, run) => {
      if (upload && !cleared && /count\(\*\)::int AS n FROM viewer_unknown_documents u/.test(text)) {
        cleared = true;
        await t.handle.sql`UPDATE viewer_unknown_documents SET gone_at = now()
          WHERE provider = ${e.provider} AND external_id = ${upload}`;
      }
      return run();
    });
    let reads = 0;
    const store: WorkingCopyStore = {
      ...e.store,
      instantJson: async (id) => {
        const json = await e.store.instantJson(id);
        if (++reads > 1) return json;
        // The lease runs out, another document takes the last place, and a reconciliation lists
        // the upload as unknown before the create records it.
        await t.handle.sql`UPDATE pdf_working_copies SET lease_until = now() - interval '1 second'
          WHERE item_id = ${a.item.id} AND state = 'creating'`;
        await e.view(w.alice, other.item.id);
        await t.handle.sql`INSERT INTO viewer_unknown_documents (provider, external_id, last_seen_at)
          VALUES (${e.provider}, ${id}, now())`;
        upload = id;
        return json;
      },
    };
    await expect(e.edit(w.alice, a.item.id, { store, deps: { ...e.deps, db } })).rejects.toBeDefined();
    expect(cleared, "the reconciliation ran during the check").toBe(true);
    const [first] = await rows(a.item.id);
    expect(first, "three documents for a cap of two: abandoned").toMatchObject({
      external_id: upload,
      end_reason: "create_abandoned",
    });
  });

  it("a renewal that waits on its row while the lease runs out does not bring the lease back when the row's holder rolls back (fix2-create-audit, O3, review round 2)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "a renewal held by a lock that rolls back");
    let finished = 0;
    const db = interceptQueries(e.deps.db, async (text, run) => {
      const r = await run();
      if (/UPDATE pdf_working_copies SET lease_until =/.test(text)) finished++;
      return r;
    });
    const rollback = new Error("test: the row's holder rolls back");
    let runOut: boolean | undefined;
    const store: WorkingCopyStore = {
      ...e.store,
      upload: async (bytes, mediaType) => {
        const id = await e.store.upload(bytes, mediaType);
        const [row] = await t.handle.sql<{ id: string }[]>`
          SELECT id FROM pdf_working_copies WHERE item_id = ${a.item.id} AND state = 'creating'`;
        const rowId = row?.id ?? "";
        const expired = async () => {
          const [r] = await t.handle.sql<{ out: boolean }[]>`
            SELECT lease_until < clock_timestamp() AS out FROM pdf_working_copies WHERE id = ${rowId}`;
          return r?.out;
        };
        let before = 0;
        await t.handle.sql
          .begin(async (tx) => {
            await tx`SELECT 1 FROM pdf_working_copies WHERE id = ${rowId} FOR UPDATE`;
            const [me] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
            // A renewal waits on the row...
            await expect
              .poll(
                async () => {
                  const [r] = await t.handle.sql<{ n: number }[]>`SELECT count(*)::int AS n
                    FROM pg_stat_activity WHERE ${me?.pid ?? 0}::int = ANY(pg_blocking_pids(pid))`;
                  return r?.n ?? 0;
                },
                { timeout: 5_000, interval: 10 },
              )
              .toBeGreaterThan(0);
            // ...while the lease runs out; then the holder rolls back, having changed nothing.
            await expect.poll(expired, { timeout: 5_000, interval: 10 }).toBe(true);
            before = finished;
            throw rollback;
          })
          .catch((err: unknown) => {
            if (err !== rollback) throw err;
          });
        await expect.poll(() => finished, { timeout: 5_000, interval: 10 }).toBeGreaterThan(before);
        runOut = await expired();
        return id;
      },
    };
    await e.edit(w.alice, a.item.id, { store, leaseMs: 900, deps: { ...e.deps, db } }).catch(() => {});
    expect(runOut, "the waiting renewal left the lease run out").toBe(true);
  });

  it("a listing that started while a create's final transaction waited does not bring its unknown entry back (fix2-create-audit, O3, review round 2)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "recorded while a listing ran");
    let listStartedAt: Date | null = null;
    let sharing: Promise<unknown> = Promise.resolve("not started");
    let reads = 0;
    const store: WorkingCopyStore = {
      ...e.store,
      instantJson: async (id) => {
        const json = await e.store.instantJson(id);
        if (++reads > 1) return json;
        // An earlier reconciliation listed the upload before the create recorded it.
        await t.handle.sql`INSERT INTO viewer_unknown_documents (provider, external_id, last_seen_at)
          VALUES (${e.provider}, ${id}, now() - interval '1 minute')`;
        let locked: () => void = () => {};
        const isLocked = new Promise<void>((r) => {
          locked = r;
        });
        sharing = t.handle.sql
          .begin(async (tx) => {
            await tx`SELECT 1 FROM items WHERE id = ${a.item.id} FOR UPDATE`;
            const [me] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
            locked();
            for (let i = 0; ; i++) {
              const [r] = await t.handle.sql<{ n: number }[]>`SELECT count(*)::int AS n
                FROM pg_stat_activity WHERE ${me?.pid ?? 0}::int = ANY(pg_blocking_pids(pid))`;
              if ((r?.n ?? 0) > 0) break;
              if (i > 1000) throw new Error("the final transaction never waited for the item");
              await new Promise((r) => setImmediate(r));
            }
            // The final transaction has started and waits: a new listing starts now.
            const [now] = await t.handle.sql<{ at: Date }[]>`SELECT clock_timestamp() AS at`;
            listStartedAt = now?.at ?? null;
          })
          .then(
            () => "committed",
            (err: unknown) => err,
          );
        await isLocked;
        return json;
      },
    };
    await expect(e.edit(w.alice, a.item.id, { store })).resolves.toMatchObject({ created: true });
    expect(await sharing).toBe("committed");
    const [row] = await rows(a.item.id);
    const externalId = row?.external_id as string;
    // That listing classified the upload before the create committed, and writes its entry now,
    // as reconcileViewerDocuments does (viewer-documents.ts).
    await t.handle.sql`
      INSERT INTO viewer_unknown_documents (provider, external_id, provider_created_at, last_seen_at)
      VALUES (${e.provider}, ${externalId}, null, ${listStartedAt})
      ON CONFLICT (provider, external_id) DO UPDATE SET
        last_seen_at = GREATEST(viewer_unknown_documents.last_seen_at, EXCLUDED.last_seen_at),
        gone_at = CASE WHEN viewer_unknown_documents.gone_at < EXCLUDED.last_seen_at
                       THEN NULL ELSE viewer_unknown_documents.gone_at END`;
    const [entry] = await t.handle.sql<{ gone: boolean }[]>`
      SELECT gone_at IS NOT NULL AS gone FROM viewer_unknown_documents
      WHERE provider = ${e.provider} AND external_id = ${externalId}`;
    expect(entry?.gone, "still gone: the row knew it after that listing started").toBe(true);
  });

  it("a create whose row was taken over marks the upload it lists as unknown known: its orphan row records it (fix2-create-audit, O3, review round 2)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "taken over mid-upload");
    let upload = "";
    const store: WorkingCopyStore = {
      ...e.store,
      upload: async (bytes, mediaType) => {
        const id = await e.store.upload(bytes, mediaType);
        if (upload) return id; // the open's next try: left alone
        upload = id;
        await t.handle.sql`INSERT INTO viewer_unknown_documents (provider, external_id, last_seen_at)
          VALUES (${e.provider}, ${id}, now())`;
        // Another open took the row over (its lease, not this create's).
        await t.handle.sql`UPDATE pdf_working_copies SET lease_id = ${randomUUID()},
            lease_until = now() - interval '1 second'
          WHERE item_id = ${a.item.id} AND state = 'creating'`;
        return id;
      },
    };
    await e.edit(w.alice, a.item.id, { store }).catch(() => {});
    const [entry] = await t.handle.sql<{ gone: boolean }[]>`
      SELECT gone_at IS NOT NULL AS gone FROM viewer_unknown_documents
      WHERE provider = ${e.provider} AND external_id = ${upload}`;
    expect(entry?.gone, "gone: the orphan row knows it").toBe(true);
  });

  it("a create whose logger throws after a failed Instant JSON read stops renewing its lease and gives its upload up (fix2-create-audit, O3, review round 2; R38)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "logger throws");
    const store: WorkingCopyStore = {
      ...e.store,
      instantJson: async () => {
        throw new Error("test: the Instant JSON read fails");
      },
    };
    const log = (line: string) => {
      if (line.includes("could not read the new copy's Instant JSON"))
        throw new Error("test: the logger throws");
    };
    await expect(e.edit(w.alice, a.item.id, { store, leaseMs: 300, log })).rejects.toThrow(
      "the logger throws",
    );
    // Nothing renews it any more: the lease runs out (a renewal still running keeps it live).
    await expect
      .poll(
        async () => {
          const [r] = await t.handle.sql<
            { live: number }[]
          >`SELECT count(*)::int AS live FROM pdf_working_copies
            WHERE item_id = ${a.item.id} AND state = 'creating' AND lease_until > clock_timestamp()`;
          return r?.live;
        },
        { timeout: 3_000, interval: 20 },
      )
      .toBe(0);
    // The upload already at DWS is not left without a row naming it: the row records it,
    // ended, and the purge deletes it.
    expect(e.fake.uploads, "one upload").toBe(1);
    expect(e.fake.documents.size, "the create's upload was deleted at DWS").toBe(0);
    const left = await t.handle.sql<{ state: string; end_reason: string | null; named: boolean }[]>`
      SELECT state, end_reason, external_id IS NOT NULL AS named FROM pdf_working_copies
      WHERE item_id = ${a.item.id}`;
    expect(left, "the create's row records its upload, ended").toEqual([
      { state: "ended", end_reason: "create_failed", named: true },
    ]);
  });

  it("a create whose logger throws after a failed Instant JSON read, its row taken over meanwhile, gives its upload a row of its own (R38)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "logger throws, row taken over");
    let upload = "";
    const store: WorkingCopyStore = {
      ...e.store,
      upload: async (b, mt) => {
        upload = await e.store.upload(b, mt);
        return upload;
      },
      instantJson: async () => {
        // Another opener takes the row over while this read is on its way.
        await t.handle.sql`UPDATE pdf_working_copies SET lease_id = 'taken-over'
          WHERE item_id = ${a.item.id} AND state = 'creating'`;
        throw new Error("test: the Instant JSON read fails");
      },
    };
    const log = (line: string) => {
      if (line.includes("could not read the new copy's Instant JSON"))
        throw new Error("test: the logger throws");
    };
    await expect(e.edit(w.alice, a.item.id, { store, log })).rejects.toThrow("the logger throws");
    expect(e.fake.documents.has(upload), "the create's upload was deleted at DWS").toBe(false);
    const named = await t.handle.sql<{ end_reason: string | null }[]>`
      SELECT end_reason FROM pdf_working_copies WHERE item_id = ${a.item.id} AND external_id = ${upload}`;
    expect(named, "an orphan row names the upload").toEqual([{ end_reason: "orphaned_upload" }]);
  });

  it("a create whose annotation baseline fails to record and whose logger then throws is still recorded (R38's sibling, review round 1)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "baseline fails, logger throws");
    // The baseline's insert fails in its savepoint (a test-only trigger for this version).
    const fn = `t_${randomBytes(6).toString("hex")}`;
    await t.handle.sql.unsafe(
      `CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.version_id = '${idToUuid(a.version.id)}' THEN RAISE EXCEPTION 'test: the baseline insert fails'; END IF; RETURN NEW; END $$`,
    );
    await t.handle.sql.unsafe(
      `CREATE TRIGGER ${fn} BEFORE INSERT ON version_annotation_states FOR EACH ROW EXECUTE FUNCTION ${fn}()`,
    );
    let threw = false;
    const log = (line: string) => {
      if (line.includes("annotation state")) {
        threw = true;
        throw new Error("test: the logger throws");
      }
    };
    try {
      const outcome = await e.edit(w.alice, a.item.id, { log }).then(
        (o) => o,
        (err: unknown) => err,
      );
      expect(threw, "the logger threw on the baseline's line").toBe(true);
      expect(outcome, "the open succeeds").toMatchObject({ created: true });
    } finally {
      await t.handle.sql.unsafe(`DROP TRIGGER ${fn} ON version_annotation_states`);
      await t.handle.sql.unsafe(`DROP FUNCTION ${fn}()`);
    }
    const recorded = await t.handle.sql<{ state: string; external_id: string | null; ended: boolean }[]>`
      SELECT state, external_id, end_requested_at IS NOT NULL AS ended FROM pdf_working_copies
      WHERE item_id = ${a.item.id}`;
    expect(recorded, "the row records the upload").toEqual([
      { state: "ready", external_id: e.sessions.at(-1)?.externalId, ended: false },
    ]);
    expect(e.fake.documents.size, "the one upload, named by the row").toBe(1);
  });

  it("a working copy is uploaded as application/pdf, whatever media type its shared blob row carries (fix2-create-audit, O5)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item, version } = await publishPdf(e.deps, w.alice, "blob row typed otherwise");
    // The same bytes were first written as something else: the shared row kept that type.
    await t.handle.sql`
      UPDATE blobs SET media_type = 'application/octet-stream'
      WHERE (org_id, sha256) IN (SELECT org_id, blob_sha256 FROM version_blobs WHERE version_id = ${version.id})`;
    await e.edit(w.alice, item.id);
    const uploads = e.fake.requests.filter((r) => r.operation === "upload");
    expect(uploads.at(-1)?.contentType).toBe("application/pdf");
  });

  it("a create still uploading keeps its place: its lease is renewed while its uploader is alive (fix2-create-audit, O3)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "slow upload, alive");
    let release: () => void = () => {};
    const released = new Promise<void>((r) => {
      release = r;
    });
    let firstUntil: Date | null = null;
    let uploading: () => void = () => {};
    const inUpload = new Promise<void>((r) => {
      uploading = r;
    });
    const store: WorkingCopyStore = {
      ...e.store,
      upload: async (bytes, mediaType) => {
        const [r] = await t.handle.sql<{ until: Date }[]>`SELECT lease_until AS until FROM pdf_working_copies
          WHERE item_id = ${a.item.id} AND state = 'creating'`;
        firstUntil = r?.until ?? null;
        uploading();
        await released;
        return e.store.upload(bytes, mediaType);
      },
    };
    const open = e.edit(w.alice, a.item.id, { store, leaseMs: 3_000 });
    await inUpload;
    try {
      expect(firstUntil).not.toBeNull();
      // Past the first lease's end, the create still holds a live lease: it is still counted.
      await expect
        .poll(
          async () =>
            (
              await t.handle.sql<
                { alive: boolean }[]
              >`SELECT (now() > ${firstUntil} AND lease_until > now()) AS alive
              FROM pdf_working_copies WHERE item_id = ${a.item.id} AND state = 'creating'`
            )[0]?.alive ?? false,
          { timeout: 8_000, interval: 100 },
        )
        .toBe(true);
      expect(
        await documentsOverCap(t.db, e.provider, 0, 0),
        "counted against the document cap",
      ).toBeGreaterThanOrEqual(1);
    } finally {
      release();
    }
    await expect(open).resolves.toMatchObject({ created: true });
    expect((await rows(a.item.id)).map((r) => [r.state, r.end_reason])).toEqual([["ready", null]]);
  });

  it("a create whose lease ran out is not recorded over the document cap: cached copies filled it meanwhile, so its upload is deleted (fix2-create-audit, O3)", async () => {
    const e = await env({ maxDocuments: 2, maxWorkingCopies: 1 });
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "late create, documents full");
    const x = await publishPdf(e.deps, w.alice, "cached x");
    const y = await publishPdf(e.deps, w.alice, "cached y");
    let reads = 0;
    const store: WorkingCopyStore = {
      ...e.store,
      instantJson: async (id) => {
        const json = await e.store.instantJson(id);
        if (++reads > 1) return json;
        // A's upload is back after its lease ran out (it held no place): two cached copies take
        // both documents meanwhile.
        await t.handle.sql`UPDATE pdf_working_copies SET lease_until = now() - interval '1 second'
          WHERE item_id = ${a.item.id} AND state = 'creating'`;
        await e.view(w.alice, x.item.id);
        await e.view(w.alice, y.item.id);
        return json;
      },
    };
    const result = await e.edit(w.alice, a.item.id, { store }).catch((err: unknown) => err);
    // The late upload is abandoned (and deleted); the open tries once more and is refused: the
    // two cached copies are in use, so there is no room.
    expect(result).toMatchObject({ kind: "quota" });
    const aRows = await rows(a.item.id);
    expect(aRows.map((r) => [r.state, r.end_reason])).toEqual([
      ["ended", "create_abandoned"],
      ["ended", "create_failed"],
    ]);
    expect(e.fake.documents.has(aRows[0]?.external_id as string), "its upload deleted").toBe(false);
    expect(e.fake.documents.size, "no more than DWS_MAX_DOCUMENTS stored").toBeLessThanOrEqual(2);
  });

  /**
   * Cap 1. A's create lease runs out during its upload and B takes the only place. As A's upload
   * comes back, a sharing change holds A's item (FOR UPDATE), so A's final transaction, holding
   * the cap lock, waits for the item. While it waits, B is discarded or not; then the item is
   * released. No sleeps: the item lock is released once A is seen waiting for it.
   */
  async function lateCreateWaitingForItem(discardMeanwhile: boolean) {
    const e = await env({ maxWorkingCopies: 1 });
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "late create waits for its item");
    const b = await publishPdf(e.deps, w.alice, "took the place during the upload");
    let opened: Awaited<ReturnType<typeof e.edit>> | null = null;
    let sharing: Promise<unknown> = Promise.resolve("not started");
    let reads = 0;
    const store: WorkingCopyStore = {
      ...e.store,
      instantJson: async (id) => {
        const json = await e.store.instantJson(id);
        if (++reads > 1) return json;
        // A's upload is back. Its lease has run out meanwhile, and B takes the only place.
        await t.handle.sql`UPDATE pdf_working_copies SET lease_until = now() - interval '1 second'
          WHERE item_id = ${a.item.id} AND state = 'creating'`;
        opened = await e.edit(w.alice, b.item.id);
        let locked: () => void = () => {};
        const isLocked = new Promise<void>((r) => {
          locked = r;
        });
        sharing = t.handle.sql
          .begin(async (tx) => {
            await tx`SELECT 1 FROM items WHERE id = ${a.item.id} FOR UPDATE`;
            const [me] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
            locked();
            // Until A's final transaction is waiting for this lock.
            for (let i = 0; ; i++) {
              const [r] = await t.handle.sql<{ n: number }[]>`SELECT count(*)::int AS n
                FROM pg_stat_activity WHERE ${me?.pid ?? 0}::int = ANY(pg_blocking_pids(pid))`;
              if ((r?.n ?? 0) > 0) break;
              if (i > 1000) throw new Error("A's final transaction never waited for the item");
              await new Promise((r) => setImmediate(r));
            }
            if (discardMeanwhile && opened) {
              await discardWorkingCopy(e.deps, w.alice, b.item.id, opened.workingCopy.id, { store: e.store });
            }
          })
          .then(
            () => "committed",
            (err: unknown) => err,
          );
        await isLocked;
        return json;
      },
    };
    const late = e.edit(w.alice, a.item.id, { store });
    late.catch(() => {});
    const result = await late.then(
      (r) => r,
      (err: unknown) => err,
    );
    expect(await sharing).toBe("committed");
    return { e, a, b, result, opened: opened as Awaited<ReturnType<typeof e.edit>> | null };
  }

  it("a late create that waited for its item counts the places after the wait: one freed meanwhile is its own (review of the recorded states)", async () => {
    const { e, a, result } = await lateCreateWaitingForItem(true);
    expect(result).toMatchObject({ created: true });
    // Its one upload became the live copy: not abandoned for a place that was free, and not uploaded again.
    const aRows = await rows(a.item.id);
    expect(aRows.map((r) => [r.state, r.end_reason])).toEqual([["ready", null]]);
    expect(e.fake.uploads).toBe(2);
    expect(await liveCopies(e.provider)).toBe(1);
    expect([...e.fake.documents.keys()]).toEqual([aRows[0]?.external_id]);
  });

  it("a late create that waited for its item is still abandoned when no place was freed meanwhile (review of the recorded states)", async () => {
    const { e, a, b, result, opened } = await lateCreateWaitingForItem(false);
    expect(result).toMatchObject({ reason: "limit" });
    expect((await rows(a.item.id)).map((r) => [r.state, r.end_reason])).toEqual([
      ["ended", "create_abandoned"],
    ]);
    const [bRow] = await rows(b.item.id);
    expect(bRow).toMatchObject({ id: opened?.workingCopy.id, state: "ready", end_reason: null });
    expect([...e.fake.documents.keys()]).toEqual([bRow?.external_id]);
  });

  it("a takeover that waited for the cap lock counts what is live after the wait, not at its transaction's start (review of #25)", async () => {
    const e = await env({ maxWorkingCopies: 1 });
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "abandoned, waits for the lock");
    const b = await publishPdf(e.deps, w.alice, "lease runs out during the wait");
    const abandoned = await abandonedCreate(e.provider, a.item.id);
    await createInFlight(e.provider, b.item.id, 300);
    // Another transaction holds the cap lock until B's create lease has run out.
    let locked: () => void = () => {};
    const isLocked = new Promise<void>((r) => {
      locked = r;
    });
    const held = t.handle.sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`pdf_working_copies:${e.provider}`}, 0))`;
      locked();
      await sleep(700);
    });
    await isLocked;
    const opening = e.edit(w.alice, a.item.id);
    await held;
    const opened = await opening;
    expect(opened.workingCopy.id).toBe(abandoned);
    expect(opened.created).toBe(true);
  });
});

describe("the working copy's status (review of #26)", () => {
  const status = (e: Awaited<ReturnType<typeof env>>, who: UserPrincipal, itemId: string, wc?: string) =>
    getWorkingCopyStatus(e.deps, who, itemId, { provider: e.provider, workingCopyId: wc ?? null });

  it("answers editors and owners with the live copy, who started it and when it was last opened, asking DWS nothing; refuses the rest", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob", "vic", "cora", "mallory"]);
    const { item } = await publishPdf(e.deps, w.alice, "status");
    await editorOf(e.deps, w.alice, item.id, w.bob);
    for (const [who, role] of [
      [w.vic, "viewer"],
      [w.cora, "commenter"],
    ] as const) {
      await setGrant(e.deps, w.alice, item.id, { principalType: "user", principalId: who.userId, role });
    }
    await expect(status(e, w.bob, item.id)).resolves.toMatchObject({ workingCopy: null, startedBy: null });
    const opened = await e.edit(w.bob, item.id);
    const calls = e.fake.requests.length;
    const s = await status(e, w.alice, item.id, opened.workingCopy.id);
    expect(s.workingCopy).toMatchObject({ id: opened.workingCopy.id, baseVersionNumber: 1, stale: false });
    expect(s.startedBy?.email).toContain("bob");
    expect(s.lastOpenedAt).toBeInstanceOf(Date);
    expect(s.asked).toEqual({ id: opened.workingCopy.id, live: true, endReason: null });
    expect(e.fake.requests.length, "nothing asked of DWS").toBe(calls);
    await expect(status(e, w.vic, item.id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(status(e, w.cora, item.id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(status(e, w.mallory, item.id)).rejects.toBeInstanceOf(NotFoundError);
    const denied = (await listItemAuditEvents(e.deps, w.alice, item.id)).entries.filter(
      (x) => x.action === "working_copy.status",
    );
    expect(denied.map((x) => [x.outcome, x.reason]).sort()).toEqual(
      [
        ["denied", "insufficient_role"],
        ["denied", "insufficient_role"],
        ["denied", "no_access"],
      ].sort(),
    );
  });

  it("says a copy someone discarded has ended, and why; after someone else's save, the base moved", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item } = await publishPdf(e.deps, w.alice, "status after");
    await editorOf(e.deps, w.alice, item.id, w.bob);
    const opened = await e.edit(w.alice, item.id);
    await e.save(w.bob, item.id, opened.workingCopy.id);
    const moved = await status(e, w.alice, item.id, opened.workingCopy.id);
    expect(moved.workingCopy).toMatchObject({
      id: opened.workingCopy.id,
      baseVersionNumber: 2,
      stale: false,
    });
    await discardWorkingCopy(e.deps, w.bob, item.id, opened.workingCopy.id, { store: e.store });
    const ended = await status(e, w.alice, item.id, opened.workingCopy.id);
    expect(ended).toMatchObject({
      workingCopy: null,
      asked: { id: opened.workingCopy.id, live: false, endReason: "discarded" },
    });
    // A new copy made since: the old one is still reported ended, the new one live.
    const next = await e.edit(w.bob, item.id);
    const after = await status(e, w.alice, item.id, opened.workingCopy.id);
    expect(after.workingCopy?.id).toBe(next.workingCopy.id);
    expect(after.asked).toMatchObject({ live: false, endReason: "discarded" });
  });

  it("a full cap names the items holding markup that the person owns or was given, and only counts the others (a link-only item too)", async () => {
    const e = await env({ maxWorkingCopies: 2 });
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const shared = await publishPdf(e.deps, w.alice, "Shared with Bob");
    const secret = await publishPdf(e.deps, w.alice, "Not shared with Bob");
    const bobs = await publishPdf(e.deps, w.bob, "Bob's own");
    await editorOf(e.deps, w.alice, shared.item.id, w.bob);
    await e.edit(w.alice, shared.item.id);
    await e.edit(w.alice, secret.item.id);
    const refused = await e.edit(w.bob, bobs.item.id).catch((x) => x);
    expect(refused).toBeInstanceOf(WorkingCopyConflictError);
    expect(refused).toMatchObject({
      reason: "limit",
      holders: { items: [{ id: shared.item.id, title: "Shared with Bob" }], others: 1 },
    });
    // The secret item gets an organisation link Bob could open it with: it is still not named.
    await setLinkMode(e.deps, w.alice, secret.item.id, { mode: "organisation", role: "editor" });
    const again = await e.edit(w.bob, bobs.item.id).catch((x) => x);
    expect(again.holders).toEqual({ items: [{ id: shared.item.id, title: "Shared with Bob" }], others: 1 });
    expect(JSON.stringify(again)).not.toContain("Not shared with Bob");
  });
});

describe("a save not confirmed, asked about through the status (fix-editor-state)", () => {
  it("answers whether this person's save of the named copy with that id recorded, on a live copy and on one that ended", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item } = await publishPdf(e.deps, w.alice, "save asked about");
    await editorOf(e.deps, w.alice, item.id, w.bob);
    const opened = await e.edit(w.alice, item.id);
    const saveId = randomUUID();
    const ask = (who: UserPrincipal, id: string) =>
      getWorkingCopyStatus(e.deps, who, item.id, {
        provider: e.provider,
        workingCopyId: opened.workingCopy.id,
        saveId: id,
      });
    // Not recorded yet, on a live copy: no version, and the copy is live (so it stays pending).
    expect((await ask(w.alice, saveId)).asked).toMatchObject({
      live: true,
      save: { saveId, recorded: null },
    });
    const saved = await saveWorkingCopy(
      e.deps,
      w.alice,
      item.id,
      { workingCopyId: opened.workingCopy.id, saveId },
      { store: e.store, log: silent },
    );
    const exports = e.fake.count("export");
    expect((await ask(w.alice, saveId)).asked?.save).toEqual({
      saveId,
      recorded: { id: saved.version.id, number: 2 },
    });
    expect(e.fake.count("export"), "a lookup, not a save").toBe(exports);
    // Another person's question about the same id is about their own saves: none.
    expect((await ask(w.bob, saveId)).asked?.save?.recorded).toBeNull();
    // The copy ends: the record still answers; an id that never recorded is not recorded, on a copy that ended.
    await discardWorkingCopy(e.deps, w.bob, item.id, opened.workingCopy.id, { store: e.store });
    expect((await ask(w.alice, saveId)).asked).toMatchObject({
      live: false,
      endReason: "discarded",
      save: { recorded: { number: 2 } },
    });
    expect((await ask(w.alice, randomUUID())).asked).toMatchObject({ live: false, save: { recorded: null } });
    await expect(
      getWorkingCopyStatus(e.deps, w.alice, item.id, { provider: e.provider, saveId: "x" }),
    ).rejects.toBeInstanceOf(InvalidError);
  });

  it("a renewal bound to a copy that ended is refused as gone before anything is created", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item } = await publishPdf(e.deps, w.alice, "renewal after discard");
    await editorOf(e.deps, w.alice, item.id, w.bob);
    const opened = await e.edit(w.alice, item.id);
    await discardWorkingCopy(e.deps, w.bob, item.id, opened.workingCopy.id, { store: e.store });
    const uploads = e.fake.uploads;
    const sessions = e.sessions.length;
    await expect(
      e.edit(w.alice, item.id, {
        renewal: { sessionRef: opened.sessionRef, workingCopyId: opened.workingCopy.id },
      }),
    ).rejects.toMatchObject({ reason: "gone" });
    expect(e.fake.uploads, "no new copy").toBe(uploads);
    expect(e.sessions.length, "no session").toBe(sessions);
    expect((await rows(item.id)).filter((r) => r.ended_at === null && r.state === "ready")).toEqual([]);
    // Bound to the live copy, it renews as before; unbound (an older page), it opens.
    const fresh = await e.edit(w.alice, item.id);
    const renewed = await e.edit(w.alice, item.id, {
      renewal: { sessionRef: fresh.sessionRef, workingCopyId: fresh.workingCopy.id },
    });
    expect(renewed).toMatchObject({ renewal: true, workingCopy: { id: fresh.workingCopy.id } });
  });

  it("a renewal of a copy waiting to be moved (a queued re-key) is busy, and makes no copy", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "renewal before a re-key");
    const opened = await e.edit(w.alice, item.id);
    await requestRekey(item.id); // a sharing change asked for it, and its process went away
    const uploads = e.fake.uploads;
    await expect(
      e.edit(w.alice, item.id, {
        renewal: { sessionRef: opened.sessionRef, workingCopyId: opened.workingCopy.id },
      }),
    ).rejects.toMatchObject({ reason: "busy" });
    expect(e.fake.uploads, "no copy made").toBe(uploads);
    const live = (await rows(item.id)).filter((r) => r.ended_at === null);
    expect(live.map((r) => r.id)).toEqual([opened.workingCopy.id]);
  });

  it("a discard committed while the renewal is selecting its copy is refused as gone, and no copy is made", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item } = await publishPdf(e.deps, w.alice, "renewal races a discard");
    await editorOf(e.deps, w.alice, item.id, w.bob);
    const opened = await e.edit(w.alice, item.id);
    // Bob discards it just as the renewal touches the copy it found.
    const db = Object.create(e.deps.db) as CoreDeps["db"];
    let discarded = false;
    db.execute = (async (query: Parameters<CoreDeps["db"]["execute"]>[0]) => {
      if (
        !discarded &&
        JSON.stringify((query as { queryChunks?: unknown }).queryChunks ?? "").includes(
          "SET last_session_at = now()",
        )
      ) {
        discarded = true;
        await discardWorkingCopy(e.deps, w.bob, item.id, opened.workingCopy.id, { store: e.store });
      }
      return e.deps.db.execute(query);
    }) as unknown as CoreDeps["db"]["execute"];
    const uploads = e.fake.uploads;
    await expect(
      e.edit(w.alice, item.id, {
        renewal: { sessionRef: opened.sessionRef, workingCopyId: opened.workingCopy.id },
        deps: { ...e.deps, db },
      }),
    ).rejects.toMatchObject({ reason: "gone" });
    expect(discarded).toBe(true);
    expect(e.fake.uploads, "no copy made").toBe(uploads);
  });
});

describe("renewing an edit session (review of #26)", () => {
  const editRows = async (deps: CoreDeps, who: UserPrincipal, itemId: string) =>
    (await listItemAuditEvents(deps, who, itemId)).entries
      .filter((x) => x.action === "item.edit" && x.outcome === "allowed")
      .reverse(); // oldest first

  it("is recorded as a renewal only when it names one of the person's own recent sessions on the copy, and only once", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item } = await publishPdf(e.deps, w.alice, "renewals");
    await editorOf(e.deps, w.alice, item.id, w.bob);
    const a1 = await e.edit(w.alice, item.id);
    const a2 = await e.edit(w.alice, item.id, { renewal: { sessionRef: a1.sessionRef } });
    const again = await e.edit(w.alice, item.id, { renewal: { sessionRef: a1.sessionRef } });
    const a3 = await e.edit(w.alice, item.id, { renewal: { sessionRef: a2.sessionRef } });
    // Bob naming Alice's session, and Alice naming one that was never issued: opens.
    const bob = await e.edit(w.bob, item.id, { renewal: { sessionRef: a3.sessionRef } });
    const madeUp = await e.edit(w.alice, item.id, { renewal: { sessionRef: "made-up-reference" } });
    expect([a1, a2, again, a3, bob, madeUp].map((x) => x.renewal)).toEqual([
      false,
      true,
      false,
      true,
      false,
      false,
    ]);
    const rows = await editRows(e.deps, w.alice, item.id);
    expect(rows.map((r) => r.detail.renewal ?? false)).toEqual([false, true, false, true, false, false]);
    expect(rows[1]?.detail).toMatchObject({ renewedFrom: a1.sessionRef, sessionRef: a2.sessionRef });
    expect(new Set(rows.map((r) => r.detail.sessionRef)).size, "every session has its own reference").toBe(6);
  });

  it("is an open when the named session is older than the session lifetime, belongs to another copy, or the copy is new", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item } = await publishPdf(e.deps, w.alice, "late renewal");
    await editorOf(e.deps, w.alice, item.id, w.bob);
    const first = await e.edit(w.bob, item.id);
    // A session of Alice's on this copy issued two hours ago (audit rows cannot be changed, so it
    // is written as it would have been then).
    await t.handle.sql`
      INSERT INTO audit_events (id, org_id, at, actor_user_id, action, item_id, version_id, outcome, detail)
      SELECT gen_random_uuid(), org_id, now() - interval '2 hours', ${w.alice.userId}::uuid, 'item.edit',
             id, current_version_id, 'allowed',
             ${JSON.stringify({ workingCopyId: first.workingCopy.id, created: false, sessionRef: "old-session-ref" })}::jsonb
      FROM items WHERE id = ${item.id}`;
    const late = await e.edit(w.alice, item.id, { renewal: { sessionRef: "old-session-ref" } });
    // Her recent session is on copy A. A is discarded and Bob opens a new copy B; her renewal
    // naming her session on A is an open on B.
    const onA = late.sessionRef;
    await discardWorkingCopy(e.deps, w.alice, item.id, first.workingCopy.id, { store: e.store });
    const b = await e.edit(w.bob, item.id);
    expect(b.created).toBe(true);
    const onB = await e.edit(w.alice, item.id, { renewal: { sessionRef: onA } });
    expect(onB.workingCopy.id).toBe(b.workingCopy.id);
    // A renewal claim that creates the copy is an open too.
    await discardWorkingCopy(e.deps, w.alice, item.id, b.workingCopy.id, { store: e.store });
    const fresh = await e.edit(w.alice, item.id, { renewal: { sessionRef: onB.sessionRef } });
    expect(fresh.created).toBe(true);
    expect([late, onB, fresh].map((x) => x.renewal)).toEqual([false, false, false]);
    const mine = (await editRows(e.deps, w.alice, item.id)).filter((r) => r.actor?.email?.includes("alice"));
    expect(mine.map((r) => r.detail.renewal ?? false)).toEqual([false, false, false, false]);
  });

  it("decides the renewal after the session, so the role read stays the last thing before it (C67)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item } = await publishPdf(e.deps, w.alice, "renewal looked up after the session");
    await editorOf(e.deps, w.alice, item.id, w.bob);
    const opened = await e.edit(w.bob, item.id);
    // How many sessions had been made each time the hub looked up the session Bob names.
    const lookups: number[] = [];
    const note = (query: unknown) => {
      if (JSON.stringify((query as { queryChunks?: unknown }).queryChunks ?? "").includes("renewedFrom")) {
        lookups.push(e.sessions.length);
      }
    };
    type Execute = CoreDeps["db"]["execute"];
    const db = Object.create(e.deps.db) as CoreDeps["db"];
    db.execute = (async (query: Parameters<Execute>[0]) => {
      note(query);
      return e.deps.db.execute(query);
    }) as unknown as Execute;
    db.transaction = ((fn: (tx: unknown) => Promise<unknown>, config?: unknown) =>
      e.deps.db.transaction((tx) => {
        const watched = Object.create(tx) as typeof tx;
        watched.execute = (async (query: Parameters<Execute>[0]) => {
          note(query);
          return tx.execute(query);
        }) as unknown as typeof tx.execute;
        return fn(watched);
      }, config as never)) as unknown as CoreDeps["db"]["transaction"];
    const sessions = e.sessions.length;
    const renewed = await e.edit(w.bob, item.id, {
      renewal: { sessionRef: opened.sessionRef },
      deps: { ...e.deps, db },
    });
    expect(renewed.renewal).toBe(true);
    expect(lookups, "looked up once, after the session was made").toEqual([sessions + 1]);
  });

  it("a re-key whose sharing change commits after the session is made ends the request on the new copy, as an open, and no row names the old copy for it (review of the integrated branch)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item } = await publishPdf(e.deps, w.alice, "re-keyed while renewing");
    await editorOf(e.deps, w.alice, item.id, w.bob);
    const first = await e.edit(w.alice, item.id);
    const a = first.workingCopy.id;
    const onA = async () =>
      (await editRows(e.deps, w.alice, item.id)).filter((r) => r.detail.workingCopyId === a).length;
    const rowsOnA = await onA();

    // The sharing change that removes Bob: its transaction asks for the re-key while Alice's
    // session is being made, and has not committed when the session is back.
    let commit = () => {};
    const committing = new Promise<void>((r) => {
      commit = r;
    });
    let sharingPid = 0;
    let sharing: Promise<unknown> = Promise.resolve("not started");
    let started = false;
    const duringSession = async () => {
      if (started) return;
      started = true;
      let flagged = () => {};
      const isFlagged = new Promise<void>((r) => {
        flagged = r;
      });
      sharing = t.handle.sql
        .begin(async (tx) => {
          const [me] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
          sharingPid = me?.pid ?? 0;
          await tx`SELECT 1 FROM items WHERE id = ${item.id} FOR UPDATE`;
          await tx`UPDATE pdf_working_copies SET rekey_requested_at = now()
            WHERE item_id = ${item.id} AND end_requested_at IS NULL AND state = 'ready'`;
          flagged();
          await committing;
        })
        .then(
          () => "committed",
          (err: unknown) => err,
        );
      await isFlagged;
    };
    const renewing = e.edit(w.alice, item.id, { renewal: { sessionRef: first.sessionRef }, duringSession });
    renewing.catch(() => {});
    // Until the open is waiting for the sharing change's lock, or has finished without waiting.
    let finished = false;
    void renewing.then(
      () => {
        finished = true;
      },
      () => {
        finished = true;
      },
    );
    let waited = false;
    for (let i = 0; !finished && !waited; i++) {
      if (sharingPid !== 0) {
        const [r] = await t.handle.sql<{ n: number }[]>`SELECT count(*)::int AS n
          FROM pg_stat_activity WHERE ${sharingPid}::int = ANY(pg_blocking_pids(pid))`;
        waited = (r?.n ?? 0) > 0;
      }
      if (i > 20_000) throw new Error("the open neither finished nor waited");
      await new Promise((r) => setImmediate(r));
    }
    commit();
    expect(await sharing).toBe("committed");
    const opened = await renewing;

    const live = (await rows(item.id)).find((r) => r.end_reason === null);
    expect(live?.id).not.toBe(a);
    expect(opened.workingCopy.id, "the request ends on the new copy").toBe(live?.id);
    expect(opened.renewal, "a session on the new copy is an open").toBe(false);
    expect(e.sessions.at(-1)?.externalId).toBe(live?.external_id);
    expect(await onA(), "no item.edit row names the old copy for this request").toBe(rowsOnA);
    const last = (await editRows(e.deps, w.alice, item.id)).at(-1);
    expect(last?.detail).toMatchObject({ workingCopyId: live?.id, sessionRef: opened.sessionRef });
    expect(last?.detail.renewal).toBeUndefined();
    expect(waited, "the open waited for the sharing change's lock").toBe(true);
  });

  it("two overlapping requests naming one session record one renewal and one open (review of the integrated branch)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "renewed twice at once");
    const first = await e.edit(w.alice, item.id);
    // Both sessions are being made at once: neither request goes on until both have one.
    let arrived = 0;
    let bothHere = () => {};
    const both = new Promise<void>((r) => {
      bothHere = r;
    });
    const meet = async () => {
      if (++arrived === 2) bothHere();
      await both;
    };
    const renewal = { sessionRef: first.sessionRef };
    const [x, y] = await Promise.all([
      e.edit(w.alice, item.id, { renewal, duringSession: meet }),
      e.edit(w.alice, item.id, { renewal, duringSession: meet }),
    ]);
    expect([x.renewal, y.renewal].sort()).toEqual([false, true]);
    const recorded = await editRows(e.deps, w.alice, item.id);
    expect(recorded.filter((r) => r.detail.renewedFrom === first.sessionRef)).toHaveLength(1);
    expect(
      recorded.filter((r) => r.detail.sessionRef === x.sessionRef || r.detail.sessionRef === y.sessionRef),
      "both sessions are recorded",
    ).toHaveLength(2);
  });

  it("checks access as an open does: a viewer claiming a renewal is refused, and asks DWS for nothing", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "vic"]);
    const { item } = await publishPdf(e.deps, w.alice, "renewal refused");
    const opened = await e.edit(w.alice, item.id);
    await setGrant(e.deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.vic.userId,
      role: "viewer",
    });
    const sessions = e.sessions.length;
    await expect(
      e.edit(w.vic, item.id, { renewal: { sessionRef: opened.sessionRef } }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(e.sessions.length).toBe(sessions);
  });
});

describe("saving", () => {
  it("exports the whole PDF and its Instant JSON into a new version, moves the base, and audits version.create from the working copy", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item, version: v1 } = await publishPdf(e.deps, w.alice, "save");
    await editorOf(e.deps, w.alice, item.id, w.bob);
    const opened = await e.edit(w.bob, item.id);
    const doc = e.sessions[0]?.externalId as string;
    e.fake.annotate(doc, { name: "ink-1", creatorName: "bob", type: "pspdfkit/ink" });
    e.fake.setFormValue(doc, "approved", "yes");

    const saved = await e.save(w.bob, item.id, opened.workingCopy.id);
    expect(saved.version).toMatchObject({ number: 2, parentVersionId: v1.id });
    expect(saved.version.blobs.map((b) => b.role).sort()).toEqual(["instant_json", "original"]);
    expect(saved.workingCopy).toMatchObject({ baseVersionId: saved.version.id, stale: false, saves: 1 });

    const original = await readVersionBytes(e.deps, w.alice, item.id, saved.version.id);
    expect(text(original.bytes)).toContain("% save");
    expect(text(original.bytes)).toContain("AH-FAKE-DWS-STATE");
    const state = await readVersionBytes(e.deps, w.alice, item.id, saved.version.id, "instant_json");
    const json = JSON.parse(text(state.bytes));
    expect(json.annotations.map((a: { name: string }) => a.name)).toEqual(["ink-1"]);
    expect(json.formFieldValues).toEqual([expect.objectContaining({ name: "approved", value: "yes" })]);

    const [row] = await rows(item.id);
    expect(row?.base_version_id).toBe(saved.version.id);
    const audit = await listItemAuditEvents(e.deps, w.alice, item.id);
    const created = audit.entries.find(
      (x) => x.action === "version.create" && x.versionId === saved.version.id,
    );
    expect(created?.detail).toMatchObject({ source: "working_copy", workingCopyId: opened.workingCopy.id });
    // Nothing went to DWS but reads: one upload (the copy), no new one for the save.
    expect(e.fake.uploads).toBe(1);
  });

  it("a second save while one runs is refused, and the copy stays usable", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "twice");
    const opened = await e.edit(w.alice, item.id);
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    let released = false;
    const slowStore: WorkingCopyStore = {
      ...e.store,
      exportPdf: async (id) => {
        if (!released) await held;
        return e.store.exportPdf(id);
      },
    };
    const first = saveWorkingCopy(
      e.deps,
      w.alice,
      item.id,
      { workingCopyId: opened.workingCopy.id },
      {
        store: slowStore,
        log: silent,
      },
    );
    await new Promise((r) => setTimeout(r, 100));
    await expect(e.save(w.alice, item.id, opened.workingCopy.id)).rejects.toMatchObject({
      reason: "save_in_progress",
    });
    released = true;
    release();
    await expect(first).resolves.toMatchObject({ version: { number: 2 } });
    await expect(e.save(w.alice, item.id, opened.workingCopy.id)).resolves.toMatchObject({
      version: { number: 3 },
    });
  });

  it("records a PDF and an Instant JSON that agree when someone draws during the save, and gives up as `unstable` when the copy never settles", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "unstable");
    const opened = await e.edit(w.alice, item.id);
    // Someone draws after the first export was taken and before the Instant JSON is read: the
    // window the second export exists to catch.
    let reads = 0;
    const drawing: WorkingCopyStore = {
      ...e.store,
      instantJson: async (id) => {
        if (reads++ === 0) e.fake.annotate(id, { name: "late" });
        return e.store.instantJson(id);
      },
    };
    const saved = await saveWorkingCopy(
      e.deps,
      w.alice,
      item.id,
      { workingCopyId: opened.workingCopy.id },
      {
        store: drawing,
        log: silent,
      },
    );
    const names = (role: string, b: Uint8Array) => {
      if (role === "instant_json") {
        return ((JSON.parse(text(b)).annotations ?? []) as { name: string }[]).map((a) => a.name);
      }
      // The fake's export carries its state on a marker line (fake-dws.ts exportDocument).
      const line =
        text(b)
          .split("\n")
          .find((l) => l.startsWith("%AH-FAKE-DWS-STATE ")) ?? "";
      const state = JSON.parse(
        Buffer.from(line.slice("%AH-FAKE-DWS-STATE ".length), "base64").toString("utf8"),
      );
      return (state.annotations as { name: string }[]).map((a) => a.name);
    };
    const pdfBytes = (await readVersionBytes(e.deps, w.alice, item.id, saved.version.id)).bytes;
    const jsonBytes = (await readVersionBytes(e.deps, w.alice, item.id, saved.version.id, "instant_json"))
      .bytes;
    expect(names("original", pdfBytes)).toEqual(names("instant_json", jsonBytes));
    expect(names("original", pdfBytes)).toEqual(["late"]);

    // Now someone draws between every pair of exports.
    e.fake.onExport = (id) => e.fake.annotate(id, {});
    const before = (await listVersions(e.deps, w.alice, item.id)).length;
    await expect(e.save(w.alice, item.id, opened.workingCopy.id)).rejects.toMatchObject({
      reason: "unstable",
    });
    expect((await listVersions(e.deps, w.alice, item.id)).length).toBe(before);
  });

  it("refuses an agent, a viewer, and a working copy id of another item or one that ended", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "vic"]);
    const { item } = await publishPdf(e.deps, w.alice, "refusals");
    const other = await publishPdf(e.deps, w.alice, "other");
    await setGrant(e.deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.vic.userId,
      role: "viewer",
    });
    const opened = await e.edit(w.alice, item.id);
    await expect(e.save(w.vic, item.id, opened.workingCopy.id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(e.save(w.alice, other.item.id, opened.workingCopy.id)).rejects.toMatchObject({
      reason: "gone",
    });
    await discardWorkingCopy(e.deps, w.alice, item.id, opened.workingCopy.id, { store: e.store });
    await expect(e.save(w.alice, item.id, opened.workingCopy.id)).rejects.toMatchObject({ reason: "gone" });
  });
});

describe("a save follows its request (review of #25)", () => {
  const lease = async (id: string) =>
    (
      await t.handle.sql<{ lease_id: string | null; lease_purpose: string | null }[]>`
        SELECT lease_id, lease_purpose FROM pdf_working_copies WHERE id = ${id}`
    )[0];

  it("a caller that goes away before the export stops the save: the export is not sent, nothing is recorded, the lease is given back", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "gone before export");
    const opened = await e.edit(w.alice, item.id);
    const controller = new AbortController();
    const store: WorkingCopyStore = {
      ...e.store,
      exportPdf: (id, o) => {
        controller.abort(); // the browser closed the request as the export was asked for
        return e.store.exportPdf(id, o);
      },
    };
    const exportsBefore = e.fake.count("export");
    await expect(
      saveWorkingCopy(
        e.deps,
        w.alice,
        item.id,
        { workingCopyId: opened.workingCopy.id },
        { store, signal: controller.signal, log: silent },
      ),
    ).rejects.toMatchObject({ reason: "save_stopped" });
    expect(e.fake.count("export") - exportsBefore, "the export request was stopped").toBe(0);
    expect((await listVersions(e.deps, w.alice, item.id)).length).toBe(1);
    expect(await lease(opened.workingCopy.id)).toEqual({ lease_id: null, lease_purpose: null });
    // Saving again, as the editor does next, works.
    await expect(e.save(w.alice, item.id, opened.workingCopy.id)).resolves.toMatchObject({
      version: { number: 2 },
    });
  });

  it("a caller that goes away after the blob upload stops the save before it records", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "gone before record");
    const opened = await e.edit(w.alice, item.id);
    e.fake.annotate(e.sessions[0]?.externalId as string, { name: "kept" });
    const controller = new AbortController();
    const deps: CoreDeps = { ...e.deps, hooks: { afterUpload: () => controller.abort() } };
    await expect(
      saveWorkingCopy(
        deps,
        w.alice,
        item.id,
        { workingCopyId: opened.workingCopy.id },
        { store: e.store, signal: controller.signal, log: silent },
      ),
    ).rejects.toMatchObject({ reason: "save_stopped" });
    expect((await listVersions(e.deps, w.alice, item.id)).length).toBe(1);
    expect(await lease(opened.workingCopy.id)).toEqual({ lease_id: null, lease_purpose: null });
    // The markup is still in the working copy: nothing was lost.
    expect(e.fake.doc(e.sessions[0]?.externalId as string).annotations.map((a) => a.name)).toEqual(["kept"]);
  });

  it("a save stopped after its uploads answers at once: the release of its uploaded bytes runs in the background, tracked until done (fix2-create-audit, S6)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "stopped, storage slow");
    const opened = await e.edit(w.alice, item.id);
    e.fake.annotate(e.sessions[0]?.externalId as string, { name: "new mark" });
    const controller = new AbortController();
    const real = e.deps.blobs;
    let open: () => void = () => {};
    const gate = new Promise<void>((r) => {
      open = r;
    });
    let entered: () => void = () => {};
    const deleting = new Promise<void>((r) => {
      entered = r;
    });
    const blobs: CoreDeps["blobs"] = {
      put: (ns, b, m) => real.put(ns, b, m),
      get: (r) => real.get(r),
      has: (a) => real.has(a),
      delete: async (a) => {
        entered();
        await gate; // storage is slow to delete
        return real.delete(a);
      },
    };
    const deps: CoreDeps = { ...e.deps, blobs, hooks: { afterUpload: () => controller.abort() } };
    const save = saveWorkingCopy(
      deps,
      w.alice,
      item.id,
      { workingCopyId: opened.workingCopy.id },
      { store: e.store, signal: controller.signal, log: silent },
    ).catch((err: unknown) => err);
    let drained = false;
    try {
      // Storage holds the delete of the uploaded bytes. Only that delete holds a save that waits
      // for it, so the deadline below fails such a save; a save that answers needs no deadline.
      await deleting;
      const answered = await Promise.race([
        save,
        new Promise((r) => setTimeout(() => r("still waiting for storage after 2 s"), 2_000)),
      ]);
      expect(answered).toMatchObject({ reason: "save_stopped" });
      expect(await lease(opened.workingCopy.id)).toEqual({ lease_id: null, lease_purpose: null });
      // The release is mid-delete and still tracked: it has traded the reservations for a purge
      // whose live delete lease keeps the key from being reserved, and the drain shutdown waits
      // on has not finished.
      const [purging] = await t.handle.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM blob_purges
        WHERE org_id = ${w.orgId} AND completed_at IS NULL AND delete_lease_until > now()`;
      expect(purging?.n, "the purge holds a live delete lease while storage deletes").toBeGreaterThan(0);
      const drain = waitForSettlingUploads().then(() => {
        drained = true;
      });
      await new Promise((r) => setImmediate(r));
      expect(drained, "the drain waits for the held delete").toBe(false);
      open();
      await drain;
    } finally {
      open();
    }
    expect(drained).toBe(true);
    const [left] = await t.handle.sql<{ uploads: number; pending: number }[]>`
      SELECT (SELECT count(*)::int FROM blob_uploads WHERE org_id = ${w.orgId}) AS uploads,
             (SELECT count(*)::int FROM blob_purges WHERE org_id = ${w.orgId} AND completed_at IS NULL) AS pending`;
    expect(left, "released and purged once storage answered").toEqual({ uploads: 0, pending: 0 });
    expect((await listVersions(e.deps, w.alice, item.id)).length).toBe(1);
  });

  it("a caller that goes away just before COMMIT stops the save: the last check is the transaction's last step", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "gone before commit");
    const opened = await e.edit(w.alice, item.id);
    const controller = new AbortController();
    // beforeCommit runs after the version, audit and working-copy writes, in the same transaction.
    const deps: CoreDeps = { ...e.deps, hooks: { beforeCommit: () => controller.abort() } };
    await expect(
      saveWorkingCopy(
        deps,
        w.alice,
        item.id,
        { workingCopyId: opened.workingCopy.id },
        { store: e.store, signal: controller.signal, log: silent },
      ),
    ).rejects.toMatchObject({ reason: "save_stopped" });
    expect((await listVersions(e.deps, w.alice, item.id)).length, "rolled back").toBe(1);
    expect(await lease(opened.workingCopy.id)).toEqual({ lease_id: null, lease_purpose: null });
  });

  it("a caller that goes away once the version is committed gets the version, and nothing after the commit can fail it", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "gone after commit");
    const opened = await e.edit(w.alice, item.id);
    const controller = new AbortController();
    // The save's log line is written after the commit: the caller goes away there, and the log
    // itself fails.
    const saved = await saveWorkingCopy(
      e.deps,
      w.alice,
      item.id,
      { workingCopyId: opened.workingCopy.id },
      {
        store: e.store,
        signal: controller.signal,
        log: () => {
          controller.abort();
          throw new Error("log failed");
        },
      },
    );
    expect(controller.signal.aborted).toBe(true);
    expect(saved).toMatchObject({ alreadySaved: false, version: { number: 2 } });
    expect(saved.workingCopy).toMatchObject({ baseVersionId: saved.version.id, stale: false, saves: 1 });
    expect((await listVersions(e.deps, w.alice, item.id)).length).toBe(2);
    expect(await lease(opened.workingCopy.id)).toEqual({ lease_id: null, lease_purpose: null });
  });

  it("a save that stops gives its lease back before the uploaded bytes are cleaned up, and stops between blob uploads", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "slow cleanup");
    const opened = await e.edit(w.alice, item.id);
    const controller = new AbortController();
    const real = e.deps.blobs;
    let puts = 0;
    let leaseDuringCleanup: unknown = "not read";
    const blobs: CoreDeps["blobs"] = {
      put: async (ns, b, m) => {
        puts++;
        const ref = await real.put(ns, b, m);
        controller.abort(); // the caller goes away during the first of the two uploads
        return ref;
      },
      get: (r) => real.get(r),
      has: (a) => real.has(a),
      delete: async (a) => {
        if (leaseDuringCleanup === "not read") leaseDuringCleanup = await lease(opened.workingCopy.id);
        return real.delete(a);
      },
    };
    await expect(
      saveWorkingCopy(
        { ...e.deps, blobs },
        w.alice,
        item.id,
        { workingCopyId: opened.workingCopy.id },
        { store: e.store, signal: controller.signal, log: silent },
      ),
    ).rejects.toMatchObject({ reason: "save_stopped" });
    expect(puts, "the second upload was not sent").toBe(1);
    await waitForSettlingUploads(); // the abort came during the put: the cleanup waits for it to settle
    expect(leaseDuringCleanup, "the lease was given back before the cleanup").toEqual({
      lease_id: null,
      lease_purpose: null,
    });
    expect((await listVersions(e.deps, w.alice, item.id)).length).toBe(1);
  });

  it("a save stopped while a blob upload still runs gives its lease back at once: another editor saves meanwhile, and the stopped upload's bytes are purged once it settles, never a version (review of the integrated branch)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item } = await publishPdf(e.deps, w.alice, "stuck upload");
    await editorOf(e.deps, w.alice, item.id, w.bob);
    const opened = await e.edit(w.alice, item.id);
    const doc = e.sessions[0]?.externalId as string;
    e.fake.annotate(doc, { name: "by-alice" });
    const real = e.deps.blobs;
    // Alice's first upload is held, as an S3 put that keeps retrying is: the store takes no signal.
    let release!: () => void;
    const barrier = new Promise<void>((r) => {
      release = r;
    });
    let reached!: () => void;
    const inPut = new Promise<void>((r) => {
      reached = r;
    });
    let held: StoredBlob | null = null;
    let first = true;
    const blobs: CoreDeps["blobs"] = {
      put: async (ns, b, m) => {
        if (!first) return real.put(ns, b, m);
        first = false;
        reached();
        await barrier;
        held = await real.put(ns, b, m);
        return held;
      },
      get: (r) => real.get(r),
      has: (a) => real.has(a),
      delete: (a) => real.delete(a),
    };
    const uploadsOfOrg = async () =>
      (
        await t.handle.sql<{ n: number }[]>`
          SELECT count(*)::int AS n FROM blob_uploads WHERE org_id = ${w.orgId}`
      )[0]?.n;
    const controller = new AbortController();
    const alices = saveWorkingCopy(
      { ...e.deps, blobs },
      w.alice,
      item.id,
      { workingCopyId: opened.workingCopy.id },
      { store: e.store, signal: controller.signal, log: silent },
    );
    alices.catch(() => {});
    try {
      await inPut;
      controller.abort(); // Alice's request ends while her upload is still running
      // A shutdown starting now, while her lease is still being given back, waits for the
      // stopped upload's cleanup: it never sees an empty set (review of the fix commits).
      await new Promise((r) => setImmediate(r));
      const drain = waitForSettlingUploads().then(() => "drained");
      expect(
        await Promise.race([drain, sleep(200).then(() => "waiting for the held upload")]),
        "shutdown waits for the cleanup of a stopped upload",
      ).toBe("waiting for the held upload");
      await expect
        .poll(() => lease(opened.workingCopy.id), {
          timeout: 2_000,
          message: "given back while the upload runs",
        })
        .toEqual({ lease_id: null, lease_purpose: null });
      // Raced against a deadline while the put is still held: a save that waits for the store
      // fails here, on this assertion, rather than hanging until the runner's timeout.
      const answer = await Promise.race([
        alices.then(
          () => "recorded",
          (err: unknown) => (err as { reason?: unknown }).reason ?? String(err),
        ),
        sleep(2_000).then(() => "still waiting for the store"),
      ]);
      expect(answer, "answered without waiting for the store").toBe("save_stopped");
      expect(await uploadsOfOrg(), "Alice's reservations stay while her put runs").toBe(2);
      // Bob draws and saves while Alice's upload is still held.
      e.fake.annotate(doc, { name: "by-bob" });
      const bobs = await saveWorkingCopy(
        { ...e.deps, blobs },
        w.bob,
        item.id,
        { workingCopyId: opened.workingCopy.id },
        { store: e.store, log: silent },
      );
      expect(bobs).toMatchObject({ alreadySaved: false, version: { number: 2 } });
    } finally {
      release();
    }
    await waitForSettlingUploads();
    expect(held, "Alice's put did write its bytes").not.toBeNull();
    expect(await real.has(held as unknown as StoredBlob), "and they were purged once it settled").toBe(false);
    expect(await uploadsOfOrg()).toBe(0);
    const versions = await listVersions(e.deps, w.alice, item.id);
    expect(versions.map((v) => v.number).sort(), "Alice's stopped save is no version").toEqual([1, 2]);
    expect(await lease(opened.workingCopy.id)).toEqual({ lease_id: null, lease_purpose: null });
  });

  it("a store that stops the save inside its put and then fails leaves no unhandled rejection (review of the fix commits)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "aborted in put");
    const opened = await e.edit(w.alice, item.id);
    const controller = new AbortController();
    const real = e.deps.blobs;
    const putFailed = new Error("put failed after the caller went away");
    const blobs: CoreDeps["blobs"] = {
      // The caller goes away inside put, before it returns, and the put then fails.
      put: () => {
        controller.abort();
        return Promise.reject(putFailed);
      },
      get: (r) => real.get(r),
      has: (a) => real.has(a),
      delete: (a) => real.delete(a),
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      await expect(
        saveWorkingCopy(
          { ...e.deps, blobs },
          w.alice,
          item.id,
          { workingCopyId: opened.workingCopy.id },
          { store: e.store, signal: controller.signal, log: silent },
        ),
      ).rejects.toMatchObject({ reason: "save_stopped" });
      await waitForSettlingUploads();
      await sleep(20);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(unhandled.includes(putFailed), "the put's rejection had a handler from the start").toBe(false);
    expect(await lease(opened.workingCopy.id)).toEqual({ lease_id: null, lease_purpose: null });
    expect((await listVersions(e.deps, w.alice, item.id)).length).toBe(1);
  });

  it("a COMMIT whose acknowledgement is lost after the caller went away is not called a stopped save, and a repeat finds its version", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "lost commit ack");
    const opened = await e.edit(w.alice, item.id);
    const controller = new AbortController();
    let inRecord = false;
    // Postgres commits the record, then the connection drops before the hub hears back.
    const db = Object.create(e.deps.db) as CoreDeps["db"];
    db.transaction = (async (fn: Parameters<CoreDeps["db"]["transaction"]>[0], config?: unknown) => {
      const r = await e.deps.db.transaction(fn, config as never);
      if (inRecord) {
        inRecord = false;
        controller.abort();
        throw new Error("connection lost after COMMIT");
      }
      return r;
    }) as CoreDeps["db"]["transaction"];
    const deps: CoreDeps = {
      ...e.deps,
      db,
      hooks: {
        beforeCommit: () => {
          inRecord = true;
        },
      },
    };
    const saveId = randomUUID();
    const err = await saveWorkingCopy(
      deps,
      w.alice,
      item.id,
      { workingCopyId: opened.workingCopy.id, saveId },
      { store: e.store, signal: controller.signal, log: silent },
    ).catch((x) => x);
    expect(err).toBeInstanceOf(Error);
    expect(err, "not 'nothing was saved': the version may exist").not.toBeInstanceOf(
      WorkingCopyConflictError,
    );
    expect((await listVersions(e.deps, w.alice, item.id)).length, "it was committed").toBe(2);
    const again = await saveWorkingCopy(
      e.deps,
      w.alice,
      item.id,
      { workingCopyId: opened.workingCopy.id, saveId },
      { store: e.store, log: silent },
    );
    expect(again).toMatchObject({ alreadySaved: true, version: { number: 2 } });
  });

  it("a save stopped while its failed export is being looked into answers that it stopped, not the export's error (review of the integrated branch)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "stop during lookup");
    const opened = await e.edit(w.alice, item.id);
    const controller = new AbortController();
    let exportFailed = false;
    // DWS answers 200 with JSON that is not Instant JSON: the strict check refuses it.
    const store: WorkingCopyStore = {
      ...e.store,
      instantJson: async () => {
        exportFailed = true;
        return bytes('{"not":"instant json"}');
      },
    };
    // The caller goes away while the save reads whether it still holds its lease.
    const db = Object.create(e.deps.db) as CoreDeps["db"];
    db.execute = ((query: Parameters<CoreDeps["db"]["execute"]>[0]) => {
      if (exportFailed && !controller.signal.aborted) controller.abort();
      return e.deps.db.execute(query);
    }) as CoreDeps["db"]["execute"];
    const err = await saveWorkingCopy(
      { ...e.deps, db },
      w.alice,
      item.id,
      { workingCopyId: opened.workingCopy.id },
      { store, signal: controller.signal, log: silent },
    ).catch((x) => x);
    expect(controller.signal.aborted, "the stop came during the lookup").toBe(true);
    expect(err).toBeInstanceOf(WorkingCopyConflictError);
    expect(err).toMatchObject({ reason: "save_stopped" });
    expect((await listVersions(e.deps, w.alice, item.id)).length).toBe(1);
    expect(await lease(opened.workingCopy.id)).toEqual({ lease_id: null, lease_purpose: null });
  });

  it("a lease claim whose COMMIT acknowledgement is lost gives the lease back: the next save is not refused save_in_progress (review of the integrated branch)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "lost claim ack");
    const opened = await e.edit(w.alice, item.id);
    let lost = 0;
    // Postgres commits the claim of the save lease, then the connection drops before the hub
    // hears back. The database answers again on the next query.
    const db = Object.create(e.deps.db) as CoreDeps["db"];
    db.transaction = (async (fn: Parameters<CoreDeps["db"]["transaction"]>[0], config?: unknown) => {
      const r = await e.deps.db.transaction(fn, config as never);
      if (lost === 0 && (await lease(opened.workingCopy.id))?.lease_purpose === "save") {
        lost++;
        throw new Error("connection lost after COMMIT");
      }
      return r;
    }) as CoreDeps["db"]["transaction"];
    const exportsBefore = e.fake.count("export");
    await expect(
      saveWorkingCopy(
        { ...e.deps, db },
        w.alice,
        item.id,
        { workingCopyId: opened.workingCopy.id, saveId: randomUUID() },
        { store: e.store, log: silent },
      ),
    ).rejects.toThrow("connection lost after COMMIT");
    expect(lost, "the claim's answer was the one lost").toBe(1);
    expect(e.fake.count("export"), "the save never started exporting").toBe(exportsBefore);
    expect(await lease(opened.workingCopy.id), "the committed lease was given back").toEqual({
      lease_id: null,
      lease_purpose: null,
    });
    expect((await listVersions(e.deps, w.alice, item.id)).length).toBe(1);
    await expect(e.save(w.alice, item.id, opened.workingCopy.id)).resolves.toMatchObject({
      version: { number: 2 },
    });
  });

  it("asked again with the same save id, a save that recorded answers with its version and saves nothing; another person's id never matches", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item } = await publishPdf(e.deps, w.alice, "same save id");
    await editorOf(e.deps, w.alice, item.id, w.bob);
    const opened = await e.edit(w.alice, item.id);
    const doc = e.sessions[0]?.externalId as string;
    e.fake.annotate(doc, { name: "first" });
    const saveId = randomUUID();
    const by = (who: UserPrincipal, id: string) =>
      saveWorkingCopy(
        e.deps,
        who,
        item.id,
        { workingCopyId: opened.workingCopy.id, saveId: id },
        { store: e.store, log: silent },
      );
    const first = await by(w.alice, saveId);
    expect(first).toMatchObject({ alreadySaved: false, version: { number: 2 } });
    e.fake.annotate(doc, { name: "later" });
    const exportsBefore = e.fake.count("export");
    const again = await by(w.alice, saveId);
    expect(again).toMatchObject({ alreadySaved: true, version: { id: first.version.id, number: 2 } });
    expect(again.workingCopy.baseVersionId).toBe(first.version.id);
    expect(e.fake.count("export"), "nothing exported for the repeat").toBe(exportsBefore);
    expect((await listVersions(e.deps, w.alice, item.id)).length).toBe(2);
    // Bob sending Alice's id is a save of his own.
    await expect(by(w.bob, saveId)).resolves.toMatchObject({ alreadySaved: false, version: { number: 3 } });
    // A new id saves again.
    await expect(by(w.alice, randomUUID())).resolves.toMatchObject({ version: { number: 4 } });
    const audit = await listItemAuditEvents(e.deps, w.alice, item.id);
    expect(audit.entries.find((x) => x.versionId === first.version.id)?.detail).toMatchObject({ saveId });
    await expect(by(w.alice, "not an id!")).rejects.toBeInstanceOf(InvalidError);
  });

  it("a save that runs out of time stops: a hanging export is cut short, nothing is recorded, the lease is given back", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "hanging export");
    const opened = await e.edit(w.alice, item.id);
    e.fake.exportDelayMs = 3_000;
    const started = Date.now();
    const refused = await saveWorkingCopy(
      e.deps,
      w.alice,
      item.id,
      { workingCopyId: opened.workingCopy.id },
      { store: e.store, deadlineMs: 200, log: silent },
    ).catch((err) => err);
    expect(refused).toBeInstanceOf(WorkingCopyConflictError);
    expect(refused).toMatchObject({ reason: "save_stopped" });
    expect(refused.message).toContain("did not finish within 1 second ");
    expect(Date.now() - started, "stopped at the deadline, not after the export").toBeLessThan(2_000);
    expect((await listVersions(e.deps, w.alice, item.id)).length).toBe(1);
    expect(await lease(opened.workingCopy.id)).toEqual({ lease_id: null, lease_purpose: null });
    e.fake.exportDelayMs = 0;
    await expect(e.save(w.alice, item.id, opened.workingCopy.id)).resolves.toMatchObject({
      version: { number: 2 },
    });
  });

  it("a save's lease lasts minutes, not ten: a hub that dies mid-save blocks the next save for at most WORKING_COPY_SAVE_LEASE_MS, and the refusal says how long saves run", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "lease length");
    const opened = await e.edit(w.alice, item.id);
    let seen: number | null = null;
    const store: WorkingCopyStore = {
      ...e.store,
      exportPdf: async (id, o) => {
        seen ??=
          (
            await t.handle.sql<{ s: number }[]>`
            SELECT extract(epoch FROM lease_until - now())::float AS s
            FROM pdf_working_copies WHERE id = ${opened.workingCopy.id}`
          )[0]?.s ?? null;
        return e.store.exportPdf(id, o);
      },
    };
    await saveWorkingCopy(
      e.deps,
      w.alice,
      item.id,
      { workingCopyId: opened.workingCopy.id },
      { store, log: silent },
    );
    expect(seen).not.toBeNull();
    expect(seen as unknown as number).toBeLessThanOrEqual(WORKING_COPY_SAVE_LEASE_MS / 1000);
    expect(WORKING_COPY_SAVE_LEASE_MS).toBeGreaterThan(WORKING_COPY_SAVE_DEADLINE_MS);
    expect(WORKING_COPY_SAVE_LEASE_MS).toBeLessThanOrEqual(3 * 60 * 1000);
    await holdLease(opened.workingCopy.id, "save");
    const refused = await e.save(w.alice, item.id, opened.workingCopy.id).catch((err) => err);
    expect(refused).toMatchObject({ reason: "save_in_progress" });
    expect(refused.message).toContain("records or stops within 90 seconds");
  });
});

describe("a version published while a working copy is open (C69)", () => {
  it("a save is refused as stale until it names the current version, and refused again if that moved", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "stale");
    const opened = await e.edit(w.alice, item.id);
    e.fake.annotate(e.sessions[0]?.externalId as string, { name: "mine" });
    const v2 = await addVersion(e.deps, w.alice, item.id, { bytes: pdf("v2"), mediaType: "application/pdf" });

    const refused = await e.save(w.alice, item.id, opened.workingCopy.id).catch((err) => err);
    expect(refused).toBeInstanceOf(WorkingCopyConflictError);
    expect(refused).toMatchObject({ reason: "stale", currentVersion: { id: v2.id, number: 2 } });

    const v3 = await addVersion(e.deps, w.alice, item.id, { bytes: pdf("v3"), mediaType: "application/pdf" });
    await expect(e.save(w.alice, item.id, opened.workingCopy.id, v2.id)).rejects.toMatchObject({
      reason: "stale",
      currentVersion: { id: v3.id },
    });
    const saved = await e.save(w.alice, item.id, opened.workingCopy.id, v3.id);
    expect(saved.version.number).toBe(4);
    // Its content descends from the base, version 1, which the parent records.
    expect(saved.version.parentVersionId).toBe(opened.workingCopy.baseVersionId);
    // It says what it left out: in the version's message and in the audit row (review of #25).
    expect(saved.version.message).toBe(
      "Saved from PDF markup over version 3; version 3's changes are not in it",
    );
    const audit = await listItemAuditEvents(e.deps, w.alice, item.id);
    expect(audit.entries.find((x) => x.versionId === saved.version.id)?.detail).toMatchObject({
      source: "working_copy",
      savedOverVersionId: v3.id,
      savedOverVersionNumber: 3,
    });
  });

  it("a save that names a version to save over records it only when it did save over a newer one", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item, version: v1 } = await publishPdf(e.deps, w.alice, "not over");
    const opened = await e.edit(w.alice, item.id);
    // Not stale: the current version is the base, so nothing is left out, whatever it names.
    const saved = await e.save(w.alice, item.id, opened.workingCopy.id, v1.id);
    expect(saved.version.message).toBe("Saved from PDF markup");
    const audit = await listItemAuditEvents(e.deps, w.alice, item.id);
    const detail = audit.entries.find((x) => x.versionId === saved.version.id)?.detail ?? {};
    expect(detail).not.toHaveProperty("savedOverVersionId");
    // A message of the saver's own keeps it and adds what was left out.
    const v3 = await addVersion(e.deps, w.alice, item.id, { bytes: pdf("v3"), mediaType: "application/pdf" });
    const over = await saveWorkingCopy(
      e.deps,
      w.alice,
      item.id,
      { workingCopyId: opened.workingCopy.id, overVersionId: v3.id, message: "Signed off" },
      { store: e.store, log: silent },
    );
    expect(over.version.message).toBe("Signed off (saved over version 3; version 3's changes are not in it)");
  });

  it("opening the editor replaces a stale copy that is clean and idle, and joins one that holds markup", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "replace");
    const first = await e.edit(w.alice, item.id);
    const v2 = await addVersion(e.deps, w.alice, item.id, { bytes: pdf("v2"), mediaType: "application/pdf" });
    await age(first.workingCopy.id);

    const second = await e.edit(w.alice, item.id);
    expect(second.replaced).toBe(first.workingCopy.id);
    expect(second.workingCopy).toMatchObject({ baseVersionId: v2.id, stale: false });
    const [old] = await rows(item.id);
    expect(old).toMatchObject({ end_reason: "stale_clean", state: "ended" });
    expect(e.fake.documents.size).toBe(1);

    // With markup in it, a stale copy is joined, not replaced.
    e.fake.annotate(e.sessions.at(-1)?.externalId as string, { name: "keep" });
    await addVersion(e.deps, w.alice, item.id, { bytes: pdf("v3"), mediaType: "application/pdf" });
    await age(second.workingCopy.id);
    const third = await e.edit(w.alice, item.id);
    expect(third.replaced).toBeNull();
    expect(third.workingCopy).toMatchObject({
      id: second.workingCopy.id,
      stale: true,
      currentVersionNumber: 3,
    });
  });
});

describe("restore (the exit check's second half)", () => {
  it("restoring a saved version brings its annotations back: in its bytes, and in the next working copy", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "restore");
    const opened = await e.edit(w.alice, item.id);
    const doc = e.sessions[0]?.externalId as string;
    e.fake.annotate(doc, {
      name: "first-mark",
      type: "pspdfkit/text",
      text: { format: "plain", value: "keep me" },
    });
    const v2 = await e.save(w.alice, item.id, opened.workingCopy.id);
    e.fake.removeAnnotation(doc, "first-mark");
    e.fake.annotate(doc, { name: "second-mark" });
    const v3 = await e.save(w.alice, item.id, opened.workingCopy.id);
    expect(v3.version.number).toBe(3);

    const v4 = await restoreVersion(e.deps, w.alice, item.id, v2.version.id);
    expect(v4.blobs.map((b) => b.role).sort()).toEqual(["instant_json", "original"]);
    // The copy is stale now; it is clean (saved just now), so once idle the editor replaces it
    // with a copy of version 4, and that copy has version 2's annotations.
    await age(opened.workingCopy.id);
    const again = await e.edit(w.alice, item.id);
    expect(again.replaced).toBe(opened.workingCopy.id);
    expect(again.workingCopy.baseVersionId).toBe(v4.id);
    const restored = e.fake.doc(e.sessions.at(-1)?.externalId as string);
    expect(restored.annotations.map((a) => [a.name, a.text?.value])).toEqual([["first-mark", "keep me"]]);
  });
});

describe("discarding", () => {
  it("ends the copy, deletes it at DWS, audits who, and the next open starts from the current version", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item } = await publishPdf(e.deps, w.alice, "discard");
    await editorOf(e.deps, w.alice, item.id, w.bob);
    const opened = await e.edit(w.alice, item.id);
    const doc = e.sessions[0]?.externalId as string;
    await discardWorkingCopy(e.deps, w.bob, item.id, opened.workingCopy.id, { store: e.store });
    expect(e.fake.documents.has(doc)).toBe(false);
    expect((await rows(item.id))[0]).toMatchObject({ state: "ended", end_reason: "discarded" });
    const audit = await listItemAuditEvents(e.deps, w.alice, item.id);
    expect(audit.entries.find((x) => x.action === "working_copy.discard")).toMatchObject({
      outcome: "allowed",
      actorUserId: w.bob.userId,
    });
    const next = await e.edit(w.alice, item.id);
    expect(next.created).toBe(true);
    expect(next.workingCopy.id).not.toBe(opened.workingCopy.id);
  });
});

describe("deleting the item", () => {
  it("ends its working copy and deletes the document at DWS", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "deleted");
    const opened = await e.edit(w.alice, item.id);
    const doc = e.sessions[0]?.externalId as string;
    await deleteItem(e.deps, w.alice, item.id);
    expect(e.fake.documents.has(doc)).toBe(false);
    expect((await rows(item.id))[0]).toMatchObject({
      id: opened.workingCopy.id,
      state: "ended",
      end_reason: "item_deleted",
    });
  });
});

describe("access removed or lowered (C71)", () => {
  it("removing an editor moves the copy to a new document with the markup in it, and deletes the old one", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item } = await publishPdf(e.deps, w.alice, "rekey");
    await editorOf(e.deps, w.alice, item.id, w.bob);
    const opened = await e.edit(w.bob, item.id);
    const oldDoc = e.sessions[0]?.externalId as string;
    e.fake.annotate(oldDoc, { name: "unsaved" });

    await removeGrant(e.deps, w.alice, item.id, { principalType: "user", principalId: w.bob.userId });
    expect(e.fake.documents.has(oldDoc)).toBe(false);
    const [old, current] = await rows(item.id);
    expect(old).toMatchObject({ id: opened.workingCopy.id, state: "ended", end_reason: "rekeyed" });
    expect(current).toMatchObject({ state: "ready", end_reason: null, rekey_requested_at: null });
    expect(e.fake.doc(current?.external_id as string).annotations.map((a) => a.name)).toEqual(["unsaved"]);
    await expect(e.edit(w.bob, item.id)).rejects.toBeInstanceOf(NotFoundError);
    const back = await e.edit(w.alice, item.id);
    expect(back.workingCopy.id).toBe(current?.id);
    const audit = await listItemAuditEvents(e.deps, w.alice, item.id);
    expect(audit.entries.find((x) => x.action === "working_copy.end")?.detail).toMatchObject({
      reason: "rekeyed",
      replacedById: current?.id,
    });
  });

  it("lowering an editor to viewer re-keys; raising a viewer, or an agent's grant, does not", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob", "vic"]);
    const { item } = await publishPdf(e.deps, w.alice, "lowered");
    await editorOf(e.deps, w.alice, item.id, w.bob);
    await setGrant(e.deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.vic.userId,
      role: "viewer",
    });
    await e.edit(w.alice, item.id);
    const uploads = e.fake.uploads;
    await setGrant(e.deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.vic.userId,
      role: "commenter",
    });
    expect(e.fake.uploads).toBe(uploads);
    await setGrant(e.deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "viewer",
    });
    expect(e.fake.uploads).toBe(uploads + 1);
    expect((await rows(item.id)).map((r) => r.end_reason)).toEqual(["rekeyed", null]);
  });

  it("lowering the organisation link from editor re-keys", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "link");
    await setLinkMode(e.deps, w.alice, item.id, { mode: "organisation", role: "editor" });
    await e.edit(w.alice, item.id);
    await setLinkMode(e.deps, w.alice, item.id, { mode: "organisation", role: "viewer" });
    expect((await rows(item.id)).map((r) => r.end_reason)).toEqual(["rekeyed", null]);
  });

  it("removing a viewer's or a commenter's grant, or turning off a viewer or commenter link, leaves the working copy alone (review finding 1)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "vic", "cora"]);
    const { item } = await publishPdf(e.deps, w.alice, "not editing");
    await setGrant(e.deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.vic.userId,
      role: "viewer",
    });
    await setGrant(e.deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.cora.userId,
      role: "commenter",
    });
    await setLinkMode(e.deps, w.alice, item.id, { mode: "organisation", role: "viewer" });
    await e.edit(w.alice, item.id);
    const doc = e.sessions[0]?.externalId as string;
    const uploads = e.fake.uploads;
    const exports = e.fake.count("export");

    await removeGrant(e.deps, w.alice, item.id, { principalType: "user", principalId: w.vic.userId });
    await removeGrant(e.deps, w.alice, item.id, { principalType: "user", principalId: w.cora.userId });
    await setLinkMode(e.deps, w.alice, item.id, { mode: "restricted" });
    await setLinkMode(e.deps, w.alice, item.id, { mode: "organisation", role: "commenter" });
    await setLinkMode(e.deps, w.alice, item.id, { mode: "restricted" });

    expect(await rows(item.id)).toEqual([
      expect.objectContaining({
        state: "ready",
        end_reason: null,
        rekey_requested_at: null,
        external_id: doc,
      }),
    ]);
    expect(e.fake.documents.has(doc)).toBe(true);
    expect(e.fake.uploads).toBe(uploads);
    expect(e.fake.count("export")).toBe(exports);
  });

  it("removing an editor's grant and turning off an editor link still re-key", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item } = await publishPdf(e.deps, w.alice, "editing lost");
    await editorOf(e.deps, w.alice, item.id, w.bob);
    await e.edit(w.alice, item.id);
    await removeGrant(e.deps, w.alice, item.id, { principalType: "user", principalId: w.bob.userId });
    expect((await rows(item.id)).map((r) => r.end_reason)).toEqual(["rekeyed", null]);
    await setLinkMode(e.deps, w.alice, item.id, { mode: "organisation", role: "editor" });
    await setLinkMode(e.deps, w.alice, item.id, { mode: "restricted" });
    expect((await rows(item.id)).map((r) => r.end_reason)).toEqual(["rekeyed", "rekeyed", null]);
  });

  it("when the export fails the old document is deleted anyway and the loss is audited", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item } = await publishPdf(e.deps, w.alice, "rekey-fails");
    await editorOf(e.deps, w.alice, item.id, w.bob);
    await e.edit(w.bob, item.id);
    const oldDoc = e.sessions[0]?.externalId as string;
    e.fake.failNext("export", { status: 503 });
    await removeGrant(e.deps, w.alice, item.id, { principalType: "user", principalId: w.bob.userId });
    expect(e.fake.documents.has(oldDoc)).toBe(false);
    expect((await rows(item.id)).map((r) => [r.state, r.end_reason])).toEqual([["ended", "access_revoked"]]);
    const audit = await listItemAuditEvents(e.deps, w.alice, item.id);
    expect(audit.entries.find((x) => x.action === "working_copy.end")?.detail).toMatchObject({
      reason: "access_revoked",
      unsavedMarkupLost: true,
    });
  });

  it("a mark drawn while the copy is being moved is in the new document: the move is retried (review finding 2)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item } = await publishPdf(e.deps, w.alice, "drawn during the move");
    await editorOf(e.deps, w.alice, item.id, w.bob);
    await e.edit(w.alice, item.id);
    const oldDoc = e.sessions[0]?.externalId as string;
    e.fake.annotate(oldDoc, { name: "before" });
    // Alice draws after the export was taken, while the export is being uploaded.
    let uploads = 0;
    const drawing: WorkingCopyStore = {
      ...e.store,
      upload: async (b, m) => {
        if (uploads++ === 0) e.fake.annotate(oldDoc, { name: "during" });
        return e.store.upload(b, m);
      },
    };
    const lines: string[] = [];
    const r = await rekeyWorkingCopies(e.deps, {
      store: drawing,
      maxDocuments: 100,
      sessionTtlMs: SESSION_TTL_MS,
      ids: await requestRekey(item.id),
      log: (l) => lines.push(l),
      error: (l) => lines.push(l),
    });
    expect(r).toMatchObject({ rekeyed: 1, lost: 0 });
    const [, current] = await rows(item.id);
    expect(
      e.fake
        .doc(current?.external_id as string)
        .annotations.map((a) => a.name)
        .sort(),
    ).toEqual(["before", "during"]);
    // The stale upload and the old document are both deleted: only the new copy is stored.
    expect([...e.fake.documents.keys()]).toEqual([current?.external_id]);
    const audit = await listItemAuditEvents(e.deps, w.alice, item.id);
    const end = audit.entries.find((x) => x.action === "working_copy.end");
    expect(end?.detail).toMatchObject({ reason: "rekeyed", attempts: 2 });
    expect(end?.detail).not.toHaveProperty("recentMarkupMayBeLost");
    expect(lines.join("\n")).toContain("changed during the move (attempt 1 of 3)");
  });

  it("when the copy never stops changing, the move goes ahead after the bounded attempts and says recent markup may be lost", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item } = await publishPdf(e.deps, w.alice, "never settles");
    await editorOf(e.deps, w.alice, item.id, w.bob);
    await e.edit(w.alice, item.id);
    const oldDoc = e.sessions[0]?.externalId as string;
    const drawing: WorkingCopyStore = {
      ...e.store,
      upload: async (b, m) => {
        e.fake.annotate(oldDoc, {});
        return e.store.upload(b, m);
      },
    };
    const errors: string[] = [];
    const r = await rekeyWorkingCopies(e.deps, {
      store: drawing,
      maxDocuments: 100,
      sessionTtlMs: SESSION_TTL_MS,
      ids: await requestRekey(item.id),
      log: silent,
      error: (l) => errors.push(l),
    });
    expect(r).toMatchObject({ rekeyed: 1 });
    expect(e.fake.documents.has(oldDoc)).toBe(false);
    const [, current] = await rows(item.id);
    expect([...e.fake.documents.keys()]).toEqual([current?.external_id]);
    expect(e.fake.uploads).toBe(1 + 3);
    const audit = await listItemAuditEvents(e.deps, w.alice, item.id);
    expect(audit.entries.find((x) => x.action === "working_copy.end")?.detail).toMatchObject({
      reason: "rekeyed",
      attempts: 3,
      recentMarkupMayBeLost: true,
    });
    expect(errors.join("\n")).toContain("markup drawn during the last attempt may be lost");
  });

  it("a re-key during a save makes that save fail instead of recording an old document", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item } = await publishPdf(e.deps, w.alice, "rekey-save");
    await editorOf(e.deps, w.alice, item.id, w.bob);
    const opened = await e.edit(w.alice, item.id);
    let go: () => void = () => {};
    const gate = new Promise<void>((r) => {
      go = r;
    });
    const slow: WorkingCopyStore = {
      ...e.store,
      instantJson: async (id) => {
        await gate;
        return e.store.instantJson(id);
      },
    };
    const saving = saveWorkingCopy(
      e.deps,
      w.alice,
      item.id,
      { workingCopyId: opened.workingCopy.id },
      {
        store: slow,
        log: silent,
      },
    );
    await new Promise((r) => setTimeout(r, 100));
    await removeGrant(e.deps, w.alice, item.id, { principalType: "user", principalId: w.bob.userId });
    go();
    await expect(saving).rejects.toMatchObject({ reason: "gone" });
    expect((await listVersions(e.deps, w.alice, item.id)).length).toBe(1);
  });

  it("a sharing change waits a bounded time for the move, which goes on and deletes the old document (review of #25)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item } = await publishPdf(e.deps, w.alice, "slow move");
    await editorOf(e.deps, w.alice, item.id, w.bob);
    await e.edit(w.bob, item.id);
    const oldDoc = e.sessions[0]?.externalId as string;
    e.fake.annotate(oldDoc, { name: "unsaved" });
    e.fake.uploadDelayMs = 1500;
    const bounded: CoreDeps = {
      ...e.deps,
      viewerLimits: { maxDocuments: 100, sessionTtlMs: SESSION_TTL_MS, rekeyWaitMs: 100 },
    };
    const started = Date.now();
    await removeGrant(bounded, w.alice, item.id, { principalType: "user", principalId: w.bob.userId });
    expect(Date.now() - started).toBeLessThan(1000);
    // Answered before the move: still requested, and the old document is still stored.
    expect(await rows(item.id)).toEqual([
      expect.objectContaining({ state: "ready", end_reason: null, rekey_requested_at: expect.anything() }),
    ]);
    expect(e.fake.documents.has(oldDoc)).toBe(true);

    await waitForBackgroundRekeys();
    expect(e.fake.documents.has(oldDoc)).toBe(false);
    const [old, current] = await rows(item.id);
    expect(old).toMatchObject({ state: "ended", end_reason: "rekeyed" });
    expect(current).toMatchObject({ state: "ready", rekey_requested_at: null });
    expect(e.fake.doc(current?.external_id as string).annotations.map((a) => a.name)).toEqual(["unsaved"]);
  });

  it("opening the editor moves a copy still waiting for its re-key before any session; two editors at once move it once", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice", "carol"]);
    const { item } = await publishPdf(e.deps, w.alice, "pending move");
    await editorOf(e.deps, w.alice, item.id, w.carol);
    const opened = await e.edit(w.alice, item.id);
    const oldDoc = e.sessions[0]?.externalId as string;
    e.fake.annotate(oldDoc, { name: "unsaved" });
    // As a sharing change leaves it when its request stopped waiting or its process died.
    await requestRekey(item.id);
    const uploads = e.fake.uploads;
    e.fake.uploadDelayMs = 200;

    const [a, c] = await Promise.all([e.edit(w.alice, item.id), e.edit(w.carol, item.id)]);
    const issued = e.sessions.slice(1).map((s) => s.externalId);
    expect(issued).toHaveLength(2);
    expect(issued).not.toContain(oldDoc);
    expect(new Set(issued).size).toBe(1);
    expect(e.fake.documents.has(oldDoc)).toBe(false);
    expect(e.fake.uploads).toBe(uploads + 1);
    const [old, current] = await rows(item.id);
    expect(old).toMatchObject({ id: opened.workingCopy.id, state: "ended", end_reason: "rekeyed" });
    expect(current).toMatchObject({ state: "ready", rekey_requested_at: null, external_id: issued[0] });
    expect([a.workingCopy.id, c.workingCopy.id]).toEqual([current?.id, current?.id]);
    expect(e.fake.doc(issued[0] as string).annotations.map((x) => x.name)).toEqual(["unsaved"]);
  });

  it("when the move at an open fails, the old document is deleted anyway and the editor gets a fresh copy", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "pending move fails");
    await e.edit(w.alice, item.id);
    const oldDoc = e.sessions[0]?.externalId as string;
    await requestRekey(item.id);
    e.fake.failNext("export", { status: 503 });
    const again = await e.edit(w.alice, item.id);
    expect(again.created).toBe(true);
    expect(e.fake.documents.has(oldDoc)).toBe(false);
    expect(e.sessions.at(-1)?.externalId).not.toBe(oldDoc);
    expect((await rows(item.id)).map((r) => [r.state, r.end_reason])).toEqual([
      ["ended", "access_revoked"],
      ["ready", null],
    ]);
  });

  it("the re-key sweep moves what is still requested and deletes an old document whose delete failed, and calls DWS for nothing when nothing waits", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "swept");
    await e.edit(w.alice, item.id);
    const firstDoc = e.sessions[0]?.externalId as string;
    const sweep = () =>
      sweepWorkingCopyRekeys(e.deps, {
        store: e.store,
        maxDocuments: 100,
        sessionTtlMs: SESSION_TTL_MS,
        log: silent,
        error: silent,
      });

    // The request's move went through, but its delete of the old document failed.
    e.fake.failNext("delete", { status: 503 });
    await rekeyWorkingCopies(e.deps, {
      store: e.store,
      maxDocuments: 100,
      sessionTtlMs: SESSION_TTL_MS,
      ids: await requestRekey(item.id),
      log: silent,
      error: silent,
    });
    expect(e.fake.documents.has(firstDoc)).toBe(true);
    const swept = await sweep();
    expect(swept.purge).toMatchObject({ deleted: 1, failed: 0 });
    expect(e.fake.documents.has(firstDoc)).toBe(false);

    // A re-key still requested (its request gave up waiting, or its process died).
    const [, second] = await rows(item.id);
    await requestRekey(item.id);
    const moved = await sweep();
    expect(moved.rekey).toMatchObject({ rekeyed: 1, lost: 0 });
    expect(e.fake.documents.has(second?.external_id as string)).toBe(false);
    expect((await rows(item.id)).map((r) => r.end_reason)).toEqual(["rekeyed", "rekeyed", null]);

    const calls = e.fake.requests.length;
    expect(await sweep()).toEqual({
      rekey: { rekeyed: 0, lost: 0, skipped: 0, kept: 0 },
      purge: { attempted: 0, deleted: 0, alreadyGone: 0, failed: 0, skipped: 0 },
    });
    expect(e.fake.requests.length).toBe(calls);
  });

  const rekeyOf = (
    e: Awaited<ReturnType<typeof env>>,
    ids: string[],
    o: Partial<Parameters<typeof rekeyWorkingCopies>[1]> = {},
    deps: CoreDeps = e.deps,
  ) =>
    rekeyWorkingCopies(deps, {
      store: e.store,
      maxDocuments: 100,
      sessionTtlMs: SESSION_TTL_MS,
      ids,
      log: silent,
      error: silent,
      ...o,
    });

  it("a sharing change that locks the item while a move is being recorded does not deadlock with it (review of #25)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "locked while recorded");
    await e.edit(w.alice, item.id);
    const oldDoc = e.sessions[0]?.externalId as string;
    e.fake.annotate(oldDoc, { name: "unsaved" });
    const ids = await requestRekey(item.id);
    let reads = 0;
    let sharing: Promise<unknown> = Promise.resolve("not started");
    const store: WorkingCopyStore = {
      ...e.store,
      instantJson: async (id) => {
        const json = await e.store.instantJson(id);
        if (id === oldDoc && ++reads === 2) {
          // The move's last read before it records: a sharing change locks the item (FOR UPDATE)
          // now, and asks for another re-key of the copy a moment later, as removeGrant does.
          let locked: () => void = () => {};
          const isLocked = new Promise<void>((r) => {
            locked = r;
          });
          sharing = t.handle.sql
            .begin(async (tx) => {
              await tx`SELECT 1 FROM items WHERE id = ${item.id} FOR UPDATE`;
              locked();
              await sleep(300);
              await tx`UPDATE pdf_working_copies SET rekey_requested_at = now()
                WHERE item_id = ${item.id} AND end_requested_at IS NULL AND state = 'ready'`;
            })
            .then(
              () => "committed",
              (err: unknown) => err,
            );
          await isLocked;
        }
        return json;
      },
    };
    const r = await rekeyOf(e, ids, { store });
    expect(await sharing).toBe("committed");
    expect(r).toMatchObject({ rekeyed: 1, lost: 0 });
    const [old, current] = await rows(item.id);
    expect(old).toMatchObject({ end_reason: "rekeyed" });
    // The sharing change's request came before the cutover: this move answers it (the removed
    // person's tokens were on the old document, deleted now), so the new copy has none to move
    // again (wave-1 review, round 1; it was carried over before).
    expect(current).toMatchObject({ state: "ready", rekey_requested_at: null });
  });

  it("a move the database refuses to record queues its upload for deletion, gives its lease back and stays requested (review of #25)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "move not recorded");
    await e.edit(w.alice, item.id);
    const oldDoc = e.sessions[0]?.externalId as string;
    const ids = await requestRekey(item.id);
    const refusing: CoreDeps = {
      ...e.deps,
      hooks: {
        beforeCommit: (op) => {
          if (op === "working_copy.rekey") throw new Error("refused by the database");
        },
      },
    };
    await expect(rekeyOf(e, ids, {}, refusing)).rejects.toThrow("refused by the database");
    expect([...e.fake.documents.keys()]).toEqual([oldDoc]);
    const after = await rows(item.id);
    expect(after.map((r) => [r.state, r.end_reason])).toEqual(
      expect.arrayContaining([
        ["ready", null],
        ["ended", "orphaned_upload"],
      ]),
    );
    expect(after.find((r) => r.end_reason === null)?.rekey_requested_at).not.toBeNull();
    // Nothing waits for its lease to run out: the next try moves it at once.
    expect(await rekeyOf(e, ids)).toMatchObject({ rekeyed: 1, skipped: 0 });
  });

  it("a failed move's end is committed only with its audit row: the database refusing the row leaves the copy as it was (review of the integrated branch)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    for (const path of ["access_revoked", "missing_at_provider"] as const) {
      const { item } = await publishPdf(e.deps, w.alice, `end refused its audit row: ${path}`);
      const opened = await e.edit(w.alice, item.id);
      const doc = e.sessions.at(-1)?.externalId as string;
      const ids = await requestRekey(item.id);
      // The move fails (its export), or the copy is really gone (two listings and a direct read).
      if (path === "access_revoked") e.fake.failNext("export", { status: 503 });
      else e.fake.documents.delete(doc);
      // The database refuses this item's working_copy.end row, as a crash between the end and
      // its row would leave it.
      const refuse = `refuse_end_audit_${randomBytes(4).toString("hex")}`;
      await t.handle.sql.unsafe(
        `CREATE FUNCTION ${refuse}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit row refused'; END $$`,
      );
      await t.handle.sql.unsafe(
        `CREATE TRIGGER ${refuse} BEFORE INSERT ON audit_events FOR EACH ROW
         WHEN (NEW.action = 'working_copy.end' AND NEW.item_id = '${idToUuid(item.id)}') EXECUTE FUNCTION ${refuse}()`,
      );
      let outcome: unknown;
      try {
        outcome = await rekeyOf(e, ids).then(
          (r) => r,
          (err: unknown) => err,
        );
      } finally {
        await t.handle.sql.unsafe(`DROP TRIGGER ${refuse} ON audit_events`);
        await t.handle.sql.unsafe(`DROP FUNCTION ${refuse}()`);
      }
      expect(outcome, path).toBeInstanceOf(Error);
      const [row] = await rows(item.id);
      expect(row, `${path}: the end was not committed without its row`).toMatchObject({
        id: opened.workingCopy.id,
        state: "ready",
        end_reason: null,
      });
      expect(row?.rekey_requested_at, path).not.toBeNull();
      expect(await ends(e.deps, w.alice, item.id)).toEqual([]);
      // The lease is given back: the next try (and the next move on the provider) need not wait.
      const [lease] = await t.handle.sql<{ lease_until: Date | null }[]>`
        SELECT lease_until FROM pdf_working_copies WHERE id = ${opened.workingCopy.id}`;
      expect(lease?.lease_until, path).toBeNull();
    }
  });

  it("a failed move's end whose COMMIT answer is lost still deletes the old document at once (review of the integrated branch, round 2)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "end committed, answer lost");
    const opened = await e.edit(w.alice, item.id);
    const oldDoc = e.sessions[0]?.externalId as string;
    const ids = await requestRekey(item.id);
    e.fake.failNext("export", { status: 503 });
    // The end's transaction commits, then its answer is lost on the way back. (A failing move runs
    // its claim, which answers rows, its lease's renewal before the first provider call, and,
    // once the export has failed, the end, which answers true.)
    const realDb = e.deps.db;
    let lost = false;
    let exportFailed = false;
    const store: WorkingCopyStore = {
      ...e.store,
      exportPdf: async (id, o) => {
        try {
          return await e.store.exportPdf(id, o);
        } catch (err) {
          exportFailed = true;
          throw err;
        }
      },
    };
    const db = new Proxy(realDb, {
      get(target, prop) {
        if (prop === "transaction") {
          return async (fn: never) => {
            const answer = await target.transaction(fn);
            if (answer === (true as never) && exportFailed && !lost) {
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
    await expect(rekeyOf(e, ids, { store }, { ...e.deps, db })).rejects.toThrow(
      "connection lost after COMMIT",
    );
    expect(lost).toBe(true);
    const [row] = await rows(item.id);
    expect(row).toMatchObject({ id: opened.workingCopy.id, end_reason: "access_revoked" });
    expect(e.fake.documents.has(oldDoc), "the old document is deleted at once").toBe(false);
  });

  it("a move that outlasts its lease renews it: another re-key meanwhile leaves the row alone and the move completes (review of #25)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "slow healthy move");
    await e.edit(w.alice, item.id);
    const oldDoc = e.sessions[0]?.externalId as string;
    e.fake.annotate(oldDoc, { name: "unsaved" });
    const ids = await requestRekey(item.id);
    const uploads = e.fake.uploads;
    // Check the original lease in Postgres after its first deadline. The
    // competing move must still skip the row, even on a loaded worker.
    const leaseMs = 3_000;
    let inUpload!: () => void;
    const uploadStarted = new Promise<void>((r) => {
      inUpload = r;
    });
    let releaseUpload!: () => void;
    const uploadGate = new Promise<void>((r) => {
      releaseUpload = r;
    });
    const slowStore: WorkingCopyStore = {
      ...e.store,
      upload: async (b, m) => {
        inUpload();
        await uploadGate;
        return e.store.upload(b, m);
      },
    };
    const first = rekeyOf(e, ids, { leaseMs, store: slowStore });
    await uploadStarted;
    try {
      const [before] = await t.handle.sql<
        { lease_id: string; lease_until: Date }[]
      >`SELECT lease_id, lease_until FROM pdf_working_copies WHERE item_id = ${item.id} AND lease_id IS NOT NULL`;
      if (!before?.lease_id || !before.lease_until) throw new Error("missing upload lease");
      await expect
        .poll(
          async () => {
            const [row] = await t.handle.sql<
              { renewed: boolean }[]
            >`SELECT clock_timestamp() > ${before.lease_until}::timestamptz AND lease_until > clock_timestamp() AS renewed
            FROM pdf_working_copies WHERE item_id = ${item.id} AND lease_id = ${before.lease_id}`;
            return row?.renewed;
          },
          { timeout: 8_000, interval: 100 },
        )
        .toBe(true);
      expect(await rekeyOf(e, ids, { leaseMs })).toMatchObject({ rekeyed: 0, skipped: 1 });
    } finally {
      releaseUpload();
    }
    expect(await first).toMatchObject({ rekeyed: 1, lost: 0 });
    expect(e.fake.uploads).toBe(uploads + 1);
    expect(e.fake.documents.has(oldDoc)).toBe(false);
    const [, current] = await rows(item.id);
    expect(e.fake.doc(current?.external_id as string).annotations.map((a) => a.name)).toEqual(["unsaved"]);
  });

  it("an item deleted during a move: the old document is deleted when the move gives up, not when its lease runs out", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "deleted during the move");
    await e.edit(w.alice, item.id);
    const ids = await requestRekey(item.id);
    e.fake.uploadDelayMs = 400;
    const moving = rekeyOf(e, ids);
    await sleep(150);
    await deleteItem(e.deps, w.alice, item.id);
    expect(await moving).toMatchObject({ rekeyed: 0 });
    expect(e.fake.documents.size).toBe(0);
  });

  it("an item deleted during a move whose upload then fails: the move gives its lease back and the old document is deleted at once (review round 2)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "deleted, then the upload fails");
    await e.edit(w.alice, item.id);
    const ids = await requestRekey(item.id);
    const failing: WorkingCopyStore = {
      ...e.store,
      upload: async () => {
        await sleep(400);
        throw new Error("upload failed");
      },
    };
    const moving = rekeyOf(e, ids, { store: failing });
    await sleep(150);
    await deleteItem(e.deps, w.alice, item.id);
    expect(await moving).toMatchObject({ rekeyed: 0, lost: 0 });
    expect(e.fake.documents.size).toBe(0);
    expect((await rows(item.id)).map((r) => r.state)).toEqual(["ended"]);
  });

  it("a move recorded whose COMMIT answer is lost keeps its new document: the fallback orphan does not shadow the live row (review round 2)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "commit answer lost");
    await e.edit(w.alice, item.id);
    const oldDoc = e.sessions[0]?.externalId as string;
    e.fake.annotate(oldDoc, { name: "unsaved" });
    const ids = await requestRekey(item.id);
    let armed = false;
    const realDb = e.deps.db;
    // The transaction commits, then its result is lost (the connection closed after COMMIT).
    const db = new Proxy(realDb, {
      get(target, prop) {
        if (prop === "transaction") {
          return async (...args: Parameters<typeof realDb.transaction>) => {
            const out = await target.transaction(...args);
            if (armed) {
              armed = false;
              throw new Error("connection closed after COMMIT");
            }
            return out;
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const lossy: CoreDeps = {
      ...e.deps,
      db,
      hooks: {
        beforeCommit: (op) => {
          if (op === "working_copy.rekey") armed = true;
        },
      },
    };
    await expect(rekeyOf(e, ids, {}, lossy)).rejects.toThrow("connection closed after COMMIT");
    const after = await rows(item.id);
    expect(after.map((r) => r.end_reason)).not.toContain("orphaned_upload");
    const live = after.find((r) => r.end_reason === null);
    expect(live?.state).toBe("ready");
    expect(e.fake.documents.has(live?.external_id as string)).toBe(true);
    expect(e.fake.doc(live?.external_id as string).annotations.map((a) => a.name)).toEqual(["unsaved"]);
    // The old document, which still holds the removed person's token, is deleted now.
    expect(e.fake.documents.has(oldDoc)).toBe(false);
    // The move committed, so its audit row did too: it is written in the same transaction.
    const rekeyed = (await ends(e.deps, w.alice, item.id)).filter((x) => x.detail?.reason === "rekeyed");
    expect(rekeyed).toHaveLength(1);
    expect(rekeyed[0]?.detail).toMatchObject({ replacedById: live?.id });
  });

  it("at the provider's cap, a move counts its own upload and evicts a cached copy nobody has open, so the markup is kept (review round 2)", async () => {
    const e = await env({ maxDocuments: 2 });
    e.fake.maxDocuments = 2;
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "cached, opened long ago");
    const b = await publishPdf(e.deps, w.alice, "moved at the cap, cached copy present");
    const cached = await e.view(w.alice, a.item.id);
    await t.handle.sql`UPDATE viewer_documents SET last_opened_at = now() - interval '3 hours'
      WHERE item_id = ${a.item.id}`;
    await e.edit(w.alice, b.item.id);
    const docB = e.sessions[0]?.externalId as string;
    e.fake.annotate(docB, { name: "unsaved" });
    expect(e.fake.documents.size).toBe(2);

    const r = await rekeyOf(e, await requestRekey(b.item.id), { maxDocuments: 2 });
    expect(r).toMatchObject({ rekeyed: 1, lost: 0 });
    expect(e.fake.documents.has(cached.result)).toBe(false);
    const [, current] = await rows(b.item.id);
    expect(e.fake.doc(current?.external_id as string).annotations.map((x) => x.name)).toEqual(["unsaved"]);
  });

  it("at the hub's own cap, a move still uploads: only a refusal by DWS fails it, and the markup is kept (wave-1 review, blocker)", async () => {
    // The hub counts 2 against its cap of 2; DWS itself allows 3.
    const e = await env({ maxDocuments: 2 });
    e.fake.maxDocuments = 3;
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "cached, open on someone's screen");
    const b = await publishPdf(e.deps, w.alice, "moved at the hub's cap");
    const cached = await e.view(w.alice, a.item.id);
    await e.edit(w.alice, b.item.id);
    const docB = e.sessions[0]?.externalId as string;
    e.fake.annotate(docB, { name: "unsaved" });

    const r = await rekeyOf(e, await requestRekey(b.item.id), { maxDocuments: 2 });
    expect(r).toMatchObject({ rekeyed: 1, lost: 0 });
    // The protected cached copy was not evicted to make room the hub only counted.
    expect(e.fake.documents.has(cached.result)).toBe(true);
    const [, current] = await rows(b.item.id);
    expect(e.fake.doc(current?.external_id as string).annotations.map((x) => x.name)).toEqual(["unsaved"]);
    expect(e.fake.documents.has(docB)).toBe(false);
  });

  it("a move tried again at a full DWS keeps its first upload and adopts it, marked as maybe missing recent markup (wave-1 review; replaced by fix2 S3)", async () => {
    // DWS allows 2: the copy's document and one replacement, so the successor is refused.
    const e = await env();
    e.fake.maxDocuments = 2;
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "changed during the move, one spare place");
    await e.edit(w.alice, item.id);
    const oldDoc = e.sessions[0]?.externalId as string;
    e.fake.annotate(oldDoc, { name: "unsaved" });
    let exports = 0;
    // An editor draws once, while the first attempt's export is uploaded, and then stops.
    const store: WorkingCopyStore = {
      ...e.store,
      exportPdf: async (id) => {
        const out = await e.store.exportPdf(id);
        if (id === oldDoc && ++exports === 1) e.fake.annotate(oldDoc, { name: "drawn during the move" });
        return out;
      },
    };
    const r = await rekeyOf(e, await requestRekey(item.id), { store });
    expect(r).toMatchObject({ rekeyed: 1, lost: 0 });
    const [old, current] = await rows(item.id);
    expect(old).toMatchObject({ end_reason: "rekeyed" });
    expect(e.fake.doc(current?.external_id as string).annotations.map((x) => x.name)).toEqual(["unsaved"]);
    const rekeyed = (await ends(e.deps, w.alice, item.id)).find((x) => x.detail?.reason === "rekeyed");
    expect(rekeyed?.detail).toMatchObject({ recentMarkupMayBeLost: true });
    // Only the new copy's document is left.
    expect([...e.fake.documents.keys()]).toEqual([current?.external_id]);
  });

  it("a move tried again at a full DWS never deletes its first upload before a successor is stored: the first is adopted (wave-1 review, round 2; replaced by fix2 S3)", async () => {
    const e = await env();
    e.fake.maxDocuments = 2;
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "earlier upload not deletable");
    await e.edit(w.alice, item.id);
    const oldDoc = e.sessions[0]?.externalId as string;
    e.fake.annotate(oldDoc, { name: "unsaved" });
    let exports = 0;
    let deletesBeforeCutover = 0;
    const store: WorkingCopyStore = {
      ...e.store,
      exportPdf: async (id) => {
        const out = await e.store.exportPdf(id);
        if (id === oldDoc && ++exports === 1) e.fake.annotate(oldDoc, { name: "drawn during the move" });
        return out;
      },
      delete: async (id) => {
        if (id !== oldDoc) deletesBeforeCutover++;
        return e.store.delete(id);
      },
    };
    const ids = await requestRekey(item.id);
    expect(await rekeyOf(e, ids, { store })).toMatchObject({ rekeyed: 1, lost: 0, kept: 0 });
    // The first upload was never deleted; it is the live copy now.
    expect(deletesBeforeCutover).toBe(0);
    const live = (await rows(item.id)).find((r) => r.end_reason === null);
    expect(e.fake.documents.has(live?.external_id as string)).toBe(true);
    expect(e.fake.doc(live?.external_id as string).annotations.map((x) => x.name)).toEqual(["unsaved"]);
    const rekeyed = (await ends(e.deps, w.alice, item.id)).find((x) => x.detail?.reason === "rekeyed");
    expect(rekeyed?.detail).toMatchObject({ recentMarkupMayBeLost: true });
    expect(e.fake.documents.has(oldDoc)).toBe(false);
  });

  it("a read that fails after the upload keeps the upload: the move goes ahead, not settled (wave-1 review, round 1)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "read fails after the upload");
    await e.edit(w.alice, item.id);
    const oldDoc = e.sessions[0]?.externalId as string;
    e.fake.annotate(oldDoc, { name: "unsaved" });
    let reads = 0;
    const store: WorkingCopyStore = {
      ...e.store,
      instantJson: async (id) => {
        if (id === oldDoc && ++reads === 2) {
          throw new ViewerProviderError(e.store.provider, "instant_json", "unavailable", 503, "busy");
        }
        return e.store.instantJson(id);
      },
    };
    const r = await rekeyOf(e, await requestRekey(item.id), { store });
    expect(r).toMatchObject({ rekeyed: 1, lost: 0 });
    const [, current] = await rows(item.id);
    expect(e.fake.doc(current?.external_id as string).annotations.map((x) => x.name)).toEqual(["unsaved"]);
    const rekeyed = (await ends(e.deps, w.alice, item.id)).find((x) => x.detail?.reason === "rekeyed");
    expect(rekeyed?.detail).toMatchObject({ recentMarkupMayBeLost: true });
  });

  it("a copy gone at DWS right after its export is moved to the upload that has its markup (wave-1 review, round 1)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "gone after the export");
    await e.edit(w.alice, item.id);
    const oldDoc = e.sessions[0]?.externalId as string;
    e.fake.annotate(oldDoc, { name: "unsaved" });
    const store: WorkingCopyStore = {
      ...e.store,
      upload: async (b, m) => {
        const id = await e.store.upload(b, m);
        e.fake.documents.delete(oldDoc);
        return id;
      },
    };
    const r = await rekeyOf(e, await requestRekey(item.id), { store });
    expect(r).toMatchObject({ rekeyed: 1, lost: 0 });
    const [, current] = await rows(item.id);
    expect(e.fake.doc(current?.external_id as string).annotations.map((x) => x.name)).toEqual(["unsaved"]);
    const rekeyed = (await ends(e.deps, w.alice, item.id)).find((x) => x.detail?.reason === "rekeyed");
    expect(rekeyed?.detail).toMatchObject({ recentMarkupMayBeLost: true });
  });

  it("a retry whose delete of the earlier upload was applied but its answer lost never makes that upload live: the successor is (wave-1 review, rounds 1 and 2; order changed by fix2 S3)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "delete applied, answer lost");
    await e.edit(w.alice, item.id);
    const oldDoc = e.sessions[0]?.externalId as string;
    e.fake.annotate(oldDoc, { name: "unsaved" });
    let exports = 0;
    let lostOnce = false;
    const store: WorkingCopyStore = {
      ...e.store,
      exportPdf: async (id) => {
        const out = await e.store.exportPdf(id);
        if (id === oldDoc && ++exports === 1) e.fake.annotate(oldDoc, { name: "drawn during the move" });
        return out;
      },
      delete: async (id) => {
        const existed = await e.store.delete(id);
        if (!lostOnce && id !== oldDoc) {
          lostOnce = true;
          throw new ViewerProviderError(e.store.provider, "delete", "unavailable", null, "connection reset");
        }
        return existed;
      },
    };
    const ids = await requestRekey(item.id);
    expect(await rekeyOf(e, ids, { store })).toMatchObject({ rekeyed: 1, lost: 0 });
    const current = (await rows(item.id)).find((r) => r.end_reason === null);
    expect(e.fake.documents.has(current?.external_id as string)).toBe(true);
    expect(
      e.fake
        .doc(current?.external_id as string)
        .annotations.map((x) => x.name)
        .sort(),
    ).toEqual(["drawn during the move", "unsaved"]);
  });

  it("an upload DWS refuses for room frees a pending delete the hub's count missed and is tried once more (wave-1 review, round 1)", async () => {
    const e = await env();
    e.fake.maxDocuments = 3;
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "discarded, delete pending, under the hub's cap");
    const b = await publishPdf(e.deps, w.alice, "moved while DWS is full");
    const openedA = await e.edit(w.alice, a.item.id);
    await e.edit(w.alice, b.item.id);
    const [docA, docB] = e.sessions.map((x) => x.externalId) as [string, string];
    e.fake.failNext("delete", { status: 503 });
    await discardWorkingCopy(e.deps, w.alice, a.item.id, openedA.workingCopy.id, { store: e.store });
    // A document of another tool that the hub has not recorded yet: DWS is full, the hub counts 2 of 100.
    e.fake.addExternalDocument();
    e.fake.annotate(docB, { name: "unsaved" });
    const r = await rekeyOf(e, await requestRekey(b.item.id));
    expect(r).toMatchObject({ rekeyed: 1, lost: 0 });
    expect(e.fake.documents.has(docA)).toBe(false);
    const [, current] = await rows(b.item.id);
    expect(e.fake.doc(current?.external_id as string).annotations.map((x) => x.name)).toEqual(["unsaved"]);
  });

  it("an upload DWS refuses for room waits for another worker's delete in flight before trying once more (wave-1 review, round 2)", async () => {
    const e = await env();
    e.fake.maxDocuments = 3;
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "discarded, delete in flight elsewhere");
    const b = await publishPdf(e.deps, w.alice, "moved while DWS is full, delete in flight");
    const openedA = await e.edit(w.alice, a.item.id);
    await e.edit(w.alice, b.item.id);
    const docB = e.sessions[1]?.externalId as string;
    e.fake.failNext("delete", { status: 503 });
    await discardWorkingCopy(e.deps, w.alice, a.item.id, openedA.workingCopy.id, { store: e.store });
    e.fake.addExternalDocument();
    e.fake.annotate(docB, { name: "unsaved" });
    // Another worker has claimed the pending delete; its DWS call answers only once the move's
    // first upload has been refused.
    let claimed!: () => void;
    const isClaimed = new Promise<void>((r) => {
      claimed = r;
    });
    let refused!: () => void;
    const wasRefused = new Promise<void>((r) => {
      refused = r;
    });
    const gated: WorkingCopyStore = {
      ...e.store,
      delete: async (id) => {
        claimed();
        await wasRefused;
        return e.store.delete(id);
      },
    };
    const other = purgeEndedWorkingCopies(e.deps, gated, {});
    await isClaimed;
    let uploads = 0;
    const moving: WorkingCopyStore = {
      ...e.store,
      upload: async (bytes, m) => {
        try {
          return await e.store.upload(bytes, m);
        } catch (err) {
          // The other worker's delete answers a moment after the refusal: a move that tries again
          // at once is refused again; one that waits for the delete in flight is not. (A timer:
          // the wait it checks is a time-bounded poll; it cannot fail falsely, only under heavy
          // load miss a regression.)
          if (++uploads === 1) setTimeout(refused, 300);
          throw err;
        }
      },
    };
    const r = await rekeyOf(e, await requestRekey(b.item.id), { store: moving });
    expect(await other).toMatchObject({ deleted: 1 });
    expect(r).toMatchObject({ rekeyed: 1, lost: 0 });
    const live = (await rows(b.item.id)).find((x) => x.end_reason === null);
    expect(e.fake.doc(live?.external_id as string).annotations.map((x) => x.name)).toEqual(["unsaved"]);
  });

  it("two moves at once on one provider: the second waits its turn instead of competing for DWS's one spare place (wave-1 review, position 6)", async () => {
    // DWS holds two working copies and has one spare place.
    const e = await env();
    e.fake.maxDocuments = 3;
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "first move");
    const b = await publishPdf(e.deps, w.alice, "second move");
    await e.edit(w.alice, a.item.id);
    await e.edit(w.alice, b.item.id);
    const [docA, docB] = e.sessions.map((x) => x.externalId) as [string, string];
    e.fake.annotate(docA, { name: "unsaved a" });
    e.fake.annotate(docB, { name: "unsaved b" });
    // The first move is held after its upload, before its cutover.
    let uploaded!: () => void;
    const isUploaded = new Promise<void>((r) => {
      uploaded = r;
    });
    let resume!: () => void;
    const gate = new Promise<void>((r) => {
      resume = r;
    });
    const held: WorkingCopyStore = {
      ...e.store,
      upload: async (bytes, m) => {
        const id = await e.store.upload(bytes, m);
        uploaded();
        await gate;
        return id;
      },
    };
    const first = rekeyOf(e, await requestRekey(a.item.id), { store: held });
    await isUploaded;
    // Another process's sweep finds the second copy waiting meanwhile.
    const second = await rekeyOf(e, await requestRekey(b.item.id));
    expect(second).toMatchObject({ rekeyed: 0, lost: 0, skipped: 1 });
    expect(e.fake.documents.has(docB)).toBe(true);
    resume();
    expect(await first).toMatchObject({ rekeyed: 1, lost: 0 });
    // Its turn now: both copies moved, every mark kept.
    expect(
      await rekeyOf(
        e,
        (await rows(b.item.id)).filter((r) => r.end_reason === null).map((r) => r.id),
      ),
    ).toMatchObject({
      rekeyed: 1,
      lost: 0,
    });
    for (const [item, mark] of [
      [a.item.id, "unsaved a"],
      [b.item.id, "unsaved b"],
    ] as const) {
      const live = (await rows(item)).find((r) => r.end_reason === null);
      expect(e.fake.doc(live?.external_id as string).annotations.map((x) => x.name)).toEqual([mark]);
    }
  });

  it("at the provider's cap, a move waits for another worker's delete in flight instead of losing the markup (review round 2)", async () => {
    const e = await env({ maxDocuments: 2 });
    e.fake.maxDocuments = 2;
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "discarded, delete in flight");
    const b = await publishPdf(e.deps, w.alice, "moved while a delete runs");
    const openedA = await e.edit(w.alice, a.item.id);
    await e.edit(w.alice, b.item.id);
    const [docA, docB] = e.sessions.map((x) => x.externalId) as [string, string];
    e.fake.failNext("delete", { status: 503 });
    await discardWorkingCopy(e.deps, w.alice, a.item.id, openedA.workingCopy.id, { store: e.store });
    expect(e.fake.documents.has(docA)).toBe(true);
    e.fake.annotate(docB, { name: "unsaved" });
    // Another worker holds the pending delete, and its provider call is slow.
    let open!: () => void;
    const gate = new Promise<void>((r) => {
      open = r;
    });
    const gated: WorkingCopyStore = {
      ...e.store,
      delete: async (id) => {
        await gate;
        return e.store.delete(id);
      },
    };
    const other = purgeEndedWorkingCopies(e.deps, gated, {});
    await sleep(100);
    const moving = rekeyOf(e, await requestRekey(b.item.id), { maxDocuments: 2 });
    await sleep(300);
    open();
    expect(await other).toMatchObject({ deleted: 1 });
    expect(await moving).toMatchObject({ rekeyed: 1, lost: 0 });
    const [, current] = await rows(b.item.id);
    expect(e.fake.doc(current?.external_id as string).annotations.map((x) => x.name)).toEqual(["unsaved"]);
  });

  it("at the provider's cap, a pending delete of an ended copy is retried before the move's upload, so the move keeps the markup (review of #25)", async () => {
    const e = await env({ maxDocuments: 2 });
    e.fake.maxDocuments = 2;
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "discarded, delete pending");
    const b = await publishPdf(e.deps, w.alice, "moved at the cap");
    const openedA = await e.edit(w.alice, a.item.id);
    await e.edit(w.alice, b.item.id);
    const [docA, docB] = e.sessions.map((x) => x.externalId) as [string, string];
    e.fake.failNext("delete", { status: 503 });
    await discardWorkingCopy(e.deps, w.alice, a.item.id, openedA.workingCopy.id, { store: e.store });
    expect(e.fake.documents.has(docA)).toBe(true);
    e.fake.annotate(docB, { name: "unsaved" });

    const r = await rekeyOf(e, await requestRekey(b.item.id), { maxDocuments: 2 });
    expect(r).toMatchObject({ rekeyed: 1, lost: 0 });
    expect(e.fake.documents.has(docA)).toBe(false);
    const [, current] = await rows(b.item.id);
    expect(e.fake.doc(current?.external_id as string).annotations.map((x) => x.name)).toEqual(["unsaved"]);
  });

  it("the re-key sweep moves first, then retries pending deletes (wave-1 review; was deletes first, review of #25)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "sweep: delete pending");
    const b = await publishPdf(e.deps, w.alice, "sweep: move pending");
    const openedA = await e.edit(w.alice, a.item.id);
    await e.edit(w.alice, b.item.id);
    const docB = e.sessions[1]?.externalId as string;
    e.fake.failNext("delete", { status: 503 });
    await discardWorkingCopy(e.deps, w.alice, a.item.id, openedA.workingCopy.id, { store: e.store });
    await requestRekey(b.item.id);
    const from = e.fake.requests.length;
    const swept = await sweepWorkingCopyRekeys(e.deps, {
      store: e.store,
      maxDocuments: 100,
      sessionTtlMs: SESSION_TTL_MS,
      log: silent,
      error: silent,
    });
    expect(swept.rekey).toMatchObject({ rekeyed: 1 });
    expect(swept.purge).toMatchObject({ deleted: 1 });
    // The move's first read of the copy comes before any delete.
    const first = e.fake.requests.slice(from)[0];
    expect(first?.operation).toBe("instant_json");
    expect(first?.path).toContain(docB);
  });

  it("the re-key sweep deletes an old document that keeps a removed person's token before other pending deletes (wave-1 review)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "sweep: discarded first");
    const b = await publishPdf(e.deps, w.alice, "sweep: moved, old document left");
    const openedA = await e.edit(w.alice, a.item.id);
    await e.edit(w.alice, b.item.id);
    const [docA, docB] = e.sessions.map((x) => x.externalId) as [string, string];
    // The discarded copy's delete fails first (its end is the older one) ...
    e.fake.failNext("delete", { status: 503 });
    await discardWorkingCopy(e.deps, w.alice, a.item.id, openedA.workingCopy.id, { store: e.store });
    // ... then a move whose delete of the old document fails.
    e.fake.failNext("delete", { status: 503 });
    expect(await rekeyOf(e, await requestRekey(b.item.id))).toMatchObject({ rekeyed: 1 });
    expect(e.fake.documents.has(docA)).toBe(true);
    expect(e.fake.documents.has(docB)).toBe(true);
    const from = e.fake.requests.length;
    await sweepWorkingCopyRekeys(e.deps, {
      store: e.store,
      maxDocuments: 100,
      sessionTtlMs: SESSION_TTL_MS,
      log: silent,
      error: silent,
    });
    const deletes = e.fake.requests.slice(from).filter((r) => r.operation === "delete");
    expect(
      deletes.map((r) =>
        r.path.includes(docB) ? "old document" : r.path.includes(docA) ? "discarded" : r.path,
      ),
    ).toEqual(["old document", "discarded"]);
  });

  it("the re-key sweep's second delete pass leaves old documents ended for access to the first: one that fails is tried once, and the other pending delete is tried (review of the integrated branch)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "sweep: old document whose delete fails again");
    const b = await publishPdf(e.deps, w.alice, "sweep: discarded, delete pending");
    await e.edit(w.alice, a.item.id);
    const openedB = await e.edit(w.alice, b.item.id);
    const [docA, docB] = e.sessions.map((x) => x.externalId) as [string, string];
    // Both deletes failed once: a's old document after its move, then b's discarded copy.
    e.fake.failNext("delete", { status: 503 });
    expect(await rekeyOf(e, await requestRekey(a.item.id))).toMatchObject({ rekeyed: 1 });
    e.fake.failNext("delete", { status: 503 });
    await discardWorkingCopy(e.deps, w.alice, b.item.id, openedB.workingCopy.id, { store: e.store });
    const attempts = async () =>
      (
        await t.handle.sql<{ n: number }[]>`
          SELECT delete_attempts AS n FROM pdf_working_copies WHERE external_id = ${docA}`
      )[0]?.n;
    const before = await attempts();
    // a's delete fails again in the sweep's first pass.
    e.fake.failNext("delete", { status: 503 });
    const from = e.fake.requests.length;
    await sweepWorkingCopyRekeys(e.deps, {
      store: e.store,
      maxDocuments: 100,
      sessionTtlMs: SESSION_TTL_MS,
      log: silent,
      error: silent,
    });
    const deletes = e.fake.requests.slice(from).filter((r) => r.operation === "delete");
    expect(
      deletes.map((r) =>
        r.path.includes(docA) ? "old document" : r.path.includes(docB) ? "discarded" : r.path,
      ),
    ).toEqual(["old document", "discarded"]);
    expect(await attempts()).toBe((before as number) + 1);
    expect(e.fake.documents.has(docA)).toBe(true);
    expect(e.fake.documents.has(docB)).toBe(false);
  });

  it("a move the database refuses does not keep the sweep from deleting an old document that keeps a token (wave-1 review, round 1)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "sweep: old document left");
    const b = await publishPdf(e.deps, w.alice, "sweep: move refused");
    await e.edit(w.alice, a.item.id);
    await e.edit(w.alice, b.item.id);
    const docA = e.sessions[0]?.externalId as string;
    e.fake.failNext("delete", { status: 503 });
    expect(await rekeyOf(e, await requestRekey(a.item.id))).toMatchObject({ rekeyed: 1 });
    expect(e.fake.documents.has(docA)).toBe(true);
    // a's old document's delete failed more than two minutes ago: no longer holds the provider's turn.
    await t.handle.sql`UPDATE pdf_working_copies SET end_requested_at = now() - interval '3 minutes'
      WHERE end_reason = 'rekeyed' AND ended_at IS NULL`;
    await requestRekey(b.item.id);
    const refusing: CoreDeps = {
      ...e.deps,
      hooks: {
        beforeCommit: (op) => {
          if (op === "working_copy.rekey") throw new Error("refused by the database");
        },
      },
    };
    await expect(
      sweepWorkingCopyRekeys(refusing, {
        store: e.store,
        maxDocuments: 100,
        sessionTtlMs: SESSION_TTL_MS,
        log: silent,
        error: silent,
      }),
    ).rejects.toThrow("refused by the database");
    expect(e.fake.documents.has(docA)).toBe(false);
  });

  it("a move waits while the move just made still has its old document to delete (review of positions 6 and 7)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "moved, old document still stored");
    const b = await publishPdf(e.deps, w.alice, "next move");
    await e.edit(w.alice, a.item.id);
    await e.edit(w.alice, b.item.id);
    const docB = e.sessions[1]?.externalId as string;
    e.fake.failNext("delete", { status: 503 });
    expect(await rekeyOf(e, await requestRekey(a.item.id))).toMatchObject({ rekeyed: 1 });
    expect(await rekeyOf(e, await requestRekey(b.item.id))).toMatchObject({
      rekeyed: 0,
      lost: 0,
      skipped: 1,
    });
    expect(e.fake.documents.has(docB)).toBe(true);
  });

  it("with DWS full, a copy of an item deleted by older code is ended before the moves, so its place frees a move (review of positions 6 and 7)", async () => {
    const e = await env();
    e.fake.maxDocuments = 3;
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "deleted by v7, still stored");
    const b = await publishPdf(e.deps, w.alice, "moved while DWS is full");
    await e.edit(w.alice, a.item.id);
    await e.edit(w.alice, b.item.id);
    const docB = e.sessions[1]?.externalId as string;
    e.fake.addExternalDocument();
    e.fake.annotate(docB, { name: "unsaved" });
    await t.handle.sql`UPDATE items SET deleted_at = now() WHERE id = ${a.item.id}`;
    await requestRekey(b.item.id);
    const swept = await sweepWorkingCopyRekeys(e.deps, {
      store: e.store,
      maxDocuments: 100,
      sessionTtlMs: SESSION_TTL_MS,
      log: silent,
      error: silent,
    });
    expect(swept.rekey).toMatchObject({ rekeyed: 1, lost: 0 });
    const live = (await rows(b.item.id)).find((x) => x.end_reason === null);
    expect(e.fake.doc(live?.external_id as string).annotations.map((x) => x.name)).toEqual(["unsaved"]);
  });

  it("a viewer upload does not take the place a move counted on (review of positions 6 and 7)", async () => {
    // The hub and DWS both allow three documents; two are stored.
    const e = await env({ maxDocuments: 3 });
    e.fake.maxDocuments = 3;
    const w = await makeOrg(t.db, ["alice"]);
    const b = await publishPdf(e.deps, w.alice, "moved");
    const c = await publishPdf(e.deps, w.alice, "cached, on someone's screen");
    const d = await publishPdf(e.deps, w.alice, "opened in the viewer during the move");
    await e.edit(w.alice, b.item.id);
    const docB = e.sessions[0]?.externalId as string;
    await e.view(w.alice, c.item.id);
    e.fake.annotate(docB, { name: "unsaved" });
    // The move is held at its export, after its claim.
    let exporting!: () => void;
    const isExporting = new Promise<void>((r) => {
      exporting = r;
    });
    let resume!: () => void;
    const gate = new Promise<void>((r) => {
      resume = r;
    });
    const held: WorkingCopyStore = {
      ...e.store,
      exportPdf: async (id) => {
        exporting();
        await gate;
        return e.store.exportPdf(id);
      },
    };
    const moving = rekeyOf(e, await requestRekey(b.item.id), { store: held, maxDocuments: 3 });
    await isExporting;
    // The viewer's upload would be the third document: the move's replacement is counted.
    await expect(e.view(w.alice, d.item.id)).rejects.toMatchObject({ kind: "quota" });
    resume();
    expect(await moving).toMatchObject({ rekeyed: 1, lost: 0 });
    const live = (await rows(b.item.id)).find((x) => x.end_reason === null);
    expect(e.fake.doc(live?.external_id as string).annotations.map((x) => x.name)).toEqual(["unsaved"]);
  });

  it("a failed capacity query keeps the copy, still to be moved, instead of deleting it (review of positions 6 and 7)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "capacity query fails");
    const opened = await e.edit(w.alice, item.id);
    const doc = e.sessions[0]?.externalId as string;
    e.fake.annotate(doc, { name: "unsaved" });
    const ids = await requestRekey(item.id);
    const realDb = e.deps.db;
    let failed = false;
    const db = new Proxy(realDb, {
      get(target, prop) {
        if (prop === "execute") {
          return async (q: unknown) => {
            if (
              !failed &&
              JSON.stringify((q as { queryChunks?: unknown })?.queryChunks ?? "").includes(
                "viewer_unknown_documents",
              )
            ) {
              failed = true;
              throw new Error("canceling statement due to statement timeout");
            }
            return target.execute(q as never);
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const r = await rekeyOf(e, ids, {}, { ...e.deps, db });
    expect(failed).toBe(true);
    expect(r).toMatchObject({ rekeyed: 0, lost: 0, kept: 1 });
    expect(e.fake.doc(doc).annotations.map((x) => x.name)).toEqual(["unsaved"]);
    const [kept] = await rows(item.id);
    expect(kept).toMatchObject({ id: opened.workingCopy.id, state: "ready", end_reason: null });
  });

  it("a viewer upload with nothing to evict waits while a move holds the place (second review of positions 6 and 7)", async () => {
    const e = await env({ maxDocuments: 3 });
    e.fake.maxDocuments = 3;
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "second working copy");
    const b = await publishPdf(e.deps, w.alice, "moved, no cached copies");
    const d = await publishPdf(e.deps, w.alice, "opened in the viewer during the move, nothing to evict");
    await e.edit(w.alice, a.item.id);
    await e.edit(w.alice, b.item.id);
    const docB = e.sessions[1]?.externalId as string;
    e.fake.annotate(docB, { name: "unsaved" });
    let exporting!: () => void;
    const isExporting = new Promise<void>((r) => {
      exporting = r;
    });
    let resume!: () => void;
    const gate = new Promise<void>((r) => {
      resume = r;
    });
    const held: WorkingCopyStore = {
      ...e.store,
      exportPdf: async (id) => {
        exporting();
        await gate;
        return e.store.exportPdf(id);
      },
    };
    const moving = rekeyOf(e, await requestRekey(b.item.id), { store: held, maxDocuments: 3 });
    await isExporting;
    await expect(e.view(w.alice, d.item.id)).rejects.toMatchObject({ kind: "quota" });
    resume();
    expect(await moving).toMatchObject({ rekeyed: 1, lost: 0 });
  });

  it("DWS full while a document the hub knows of is still to go: the move keeps the copy instead of deleting it (second review of positions 6 and 7)", async () => {
    const e = await env();
    e.fake.maxDocuments = 3;
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "discarded, its delete keeps failing");
    const b = await publishPdf(e.deps, w.alice, "moved while DWS is full, a delete pending");
    const openedA = await e.edit(w.alice, a.item.id);
    await e.edit(w.alice, b.item.id);
    const docB = e.sessions[1]?.externalId as string;
    e.fake.failNext("delete", { status: 503, times: 5 });
    await discardWorkingCopy(e.deps, w.alice, a.item.id, openedA.workingCopy.id, {
      store: e.store,
    });
    e.fake.addExternalDocument();
    e.fake.annotate(docB, { name: "unsaved" });
    const ids = await requestRekey(b.item.id);
    expect(await rekeyOf(e, ids)).toMatchObject({ rekeyed: 0, lost: 0, kept: 1 });
    expect(e.fake.doc(docB).annotations.map((x) => x.name)).toEqual(["unsaved"]);
    expect((await rows(b.item.id)).find((r) => r.end_reason === null)?.rekey_requested_at).not.toBeNull();
  });

  it("DWS full while a cached copy's delete is pending: the move's room recovery deletes it and the move goes ahead (review of the integrated branch)", async () => {
    // DWS holds three documents and is full; the hub counts two of its 100.
    const e = await env();
    e.fake.maxDocuments = 3;
    const w = await makeOrg(t.db, ["alice"]);
    const b = await publishPdf(e.deps, w.alice, "moved while a cached copy's delete is pending");
    const c = await publishPdf(e.deps, w.alice, "cached copy whose first delete failed");
    await e.edit(w.alice, b.item.id);
    const docB = e.sessions[0]?.externalId as string;
    const docC = (await e.view(w.alice, c.item.id)).result;
    // The cached copy's access was taken away and its first delete at DWS failed; the scheduled
    // purge is off, so nothing else retries it.
    await t.handle.sql`UPDATE viewer_documents
      SET delete_requested_at = now(), delete_reason = 'access_revoked' WHERE external_id = ${docC}`;
    e.fake.failNext("delete", { status: 503 });
    expect(await purgeViewerDocuments(e.deps, e.store, { retire: false })).toMatchObject({ failed: 1 });
    e.fake.addExternalDocument();
    e.fake.annotate(docB, { name: "unsaved" });
    const r = await rekeyOf(e, await requestRekey(b.item.id));
    expect(r).toMatchObject({ rekeyed: 1, lost: 0, kept: 0 });
    expect(e.fake.documents.has(docC)).toBe(false);
    expect(e.fake.documents.has(docB)).toBe(false);
    const live = (await rows(b.item.id)).find((x) => x.end_reason === null);
    expect(e.fake.doc(live?.external_id as string).annotations.map((x) => x.name)).toEqual(["unsaved"]);
  });

  it("DWS full, a slow cached-copy delete and a discarded working copy pending: the room recovery reaches the working copy first and the move goes ahead (review of the integrated branch, round 2)", async () => {
    // DWS holds four documents and is full; the hub counts three of its 100.
    const e = await env();
    e.fake.maxDocuments = 4;
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "discarded, its place reclaimable");
    const b = await publishPdf(e.deps, w.alice, "moved while a slow cached-copy delete is pending");
    const c = await publishPdf(e.deps, w.alice, "cached copy whose delete is slow and fails");
    const openedA = await e.edit(w.alice, a.item.id);
    await e.edit(w.alice, b.item.id);
    const [docA, docB] = e.sessions.map((x) => x.externalId) as [string, string];
    const docC = (await e.view(w.alice, c.item.id)).result;
    e.fake.failNext("delete", { status: 503 });
    await discardWorkingCopy(e.deps, w.alice, a.item.id, openedA.workingCopy.id, { store: e.store });
    expect(e.fake.documents.has(docA)).toBe(true);
    await t.handle.sql`UPDATE viewer_documents
      SET delete_requested_at = now(), delete_reason = 'access_revoked' WHERE external_id = ${docC}`;
    e.fake.addExternalDocument();
    e.fake.annotate(docB, { name: "unsaved" });
    // The cached copy's delete takes longer than the whole room wait, then fails.
    const slow: WorkingCopyStore = {
      ...e.store,
      delete: async (id) => {
        if (id === docC) {
          await sleep(600);
          throw new ViewerProviderError(e.provider, "delete", "unavailable", null, "timed out");
        }
        return e.store.delete(id);
      },
    };
    const r = await rekeyOf(e, await requestRekey(b.item.id), { store: slow, roomWaitMs: 300 });
    expect(r).toMatchObject({ rekeyed: 1, lost: 0, kept: 0 });
    expect(e.fake.documents.has(docA)).toBe(false);
    const live = (await rows(b.item.id)).find((x) => x.end_reason === null);
    expect(e.fake.doc(live?.external_id as string).annotations.map((x) => x.name)).toEqual(["unsaved"]);
  });

  it("a database error in the room recovery after a refusal keeps the copy (second review of positions 6 and 7)", async () => {
    const e = await env();
    e.fake.maxDocuments = 2;
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "room recovery query fails");
    await e.edit(w.alice, item.id);
    const doc = e.sessions[0]?.externalId as string;
    e.fake.addExternalDocument();
    e.fake.annotate(doc, { name: "unsaved" });
    const ids = await requestRekey(item.id);
    const realDb = e.deps.db;
    let failed = false;
    const db = new Proxy(realDb, {
      get(target, prop) {
        if (prop === "execute") {
          return async (q: unknown) => {
            const text = JSON.stringify((q as { queryChunks?: unknown })?.queryChunks ?? "");
            if (!failed && text.includes("AND deleted_at IS NULL AND lease_until > statement_timestamp()")) {
              failed = true;
              throw new Error("canceling statement due to statement timeout");
            }
            return target.execute(q as never);
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    expect(await rekeyOf(e, ids, {}, { ...e.deps, db })).toMatchObject({ rekeyed: 0, lost: 0, kept: 1 });
    expect(failed).toBe(true);
    expect(e.fake.doc(doc).annotations.map((x) => x.name)).toEqual(["unsaved"]);
  });

  it("an item deleted by code from before 0012 has its working copy ended by the sweep and maintenance, its document deleted (wave-1 review, position 7)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    for (const run of ["sweep", "maintenance"] as const) {
      const { item } = await publishPdf(e.deps, w.alice, `deleted by v7, ${run}`);
      const opened = await e.edit(w.alice, item.id);
      const doc = e.sessions.at(-1)?.externalId as string;
      e.fake.annotate(doc, { name: "unsaved" });
      // What deleteItem did before 0012: the item tombstoned, the working copy not touched.
      await t.handle.sql`UPDATE items SET deleted_at = now() WHERE id = ${item.id}`;
      if (run === "sweep") {
        await sweepWorkingCopyRekeys(e.deps, {
          store: e.store,
          maxDocuments: 100,
          sessionTtlMs: SESSION_TTL_MS,
          log: silent,
          error: silent,
        });
      } else {
        await e.maintain();
      }
      expect(e.fake.documents.has(doc)).toBe(false);
      const [row] = await rows(item.id);
      expect(row).toMatchObject({ id: opened.workingCopy.id, state: "ended", end_reason: "item_deleted" });
    }
  });

  it("the re-key sweep starts no more deletes once its budget has passed; the move still runs (wave-1 review)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "sweep budget: delete pending");
    const b = await publishPdf(e.deps, w.alice, "sweep budget: move pending");
    const openedA = await e.edit(w.alice, a.item.id);
    await e.edit(w.alice, b.item.id);
    const docA = e.sessions[0]?.externalId as string;
    e.fake.failNext("delete", { status: 503 });
    await discardWorkingCopy(e.deps, w.alice, a.item.id, openedA.workingCopy.id, { store: e.store });
    await requestRekey(b.item.id);
    const swept = await sweepWorkingCopyRekeys(e.deps, {
      store: e.store,
      maxDocuments: 100,
      sessionTtlMs: SESSION_TTL_MS,
      deleteBudgetMs: 0,
      log: silent,
      error: silent,
    });
    expect(swept.rekey).toMatchObject({ rekeyed: 1 });
    expect(swept.purge).toMatchObject({ attempted: 0 });
    // Left for the next sweep.
    expect(e.fake.documents.has(docA)).toBe(true);
  });

  it("a re-key at the editor's open keeps a copy whose first read answers missing when the evidence cannot tell (wave-1 review, C88)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "transient 404 at the move, listing down");
    const opened = await e.edit(w.alice, item.id);
    const oldDoc = e.sessions[0]?.externalId as string;
    e.fake.annotate(oldDoc, { name: "unsaved" });
    await requestRekey(item.id);
    // The move's first Instant JSON read answers 404 and the listing fails: nothing concluded.
    e.fake.failNext("instant_json", { status: 404, body: { error: "not found" } });
    e.fake.failNext("list", { status: 503 });
    await expect(e.edit(w.alice, item.id, { recheck: true })).rejects.toMatchObject({
      name: "ViewerProviderError",
      kind: "unavailable",
    });
    expect(e.fake.documents.has(oldDoc)).toBe(true);
    const [kept] = await rows(item.id);
    expect(kept).toMatchObject({ id: opened.workingCopy.id, state: "ready", end_reason: null });
    expect(kept?.rekey_requested_at).not.toBeNull();
    // DWS answers again: the next open moves the copy, markup and all.
    const again = await e.edit(w.alice, item.id, { recheck: true });
    expect(again.workingCopy.id).not.toBe(opened.workingCopy.id);
    const [, current] = await rows(item.id);
    expect(e.fake.doc(current?.external_id as string).annotations.map((x) => x.name)).toEqual(["unsaved"]);
    expect(e.fake.documents.has(oldDoc)).toBe(false);
  });

  it("a re-key whose first read answers missing while the listing still has the copy moves it unverified, so the removed token stops (wave-1 review, round 1)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "404 on reads, listed");
    await e.edit(w.alice, item.id);
    const oldDoc = e.sessions[0]?.externalId as string;
    e.fake.annotate(oldDoc, { name: "unsaved" });
    const ids = await requestRekey(item.id);
    e.fake.failNext("instant_json", { status: 404, body: { error: "not found" } });
    const r = await rekeyOf(e, ids);
    expect(r).toMatchObject({ rekeyed: 1, lost: 0, kept: 0 });
    expect(e.fake.documents.has(oldDoc)).toBe(false);
    const [, current] = await rows(item.id);
    expect(e.fake.doc(current?.external_id as string).annotations.map((x) => x.name)).toEqual(["unsaved"]);
    const rekeyed = (await ends(e.deps, w.alice, item.id)).find((x) => x.detail?.reason === "rekeyed");
    expect(rekeyed?.detail).toMatchObject({ recentMarkupMayBeLost: true });
  });

  it("a re-key ends a copy as missing only on agreeing evidence: two listings without it and a direct read (wave-1 review, C88)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "really gone at the move");
    const opened = await e.edit(w.alice, item.id);
    const oldDoc = e.sessions[0]?.externalId as string;
    const ids = await requestRekey(item.id);
    e.fake.documents.delete(oldDoc);
    const from = e.fake.requests.length;
    const r = await rekeyOf(e, ids);
    expect(r).toMatchObject({ rekeyed: 0, lost: 1, kept: 0 });
    const [gone] = await rows(item.id);
    expect(gone).toMatchObject({ id: opened.workingCopy.id, end_reason: "missing_at_provider" });
    // The evidence: the move's read, two complete listings, and a direct read of the document.
    const ops = e.fake.requests.slice(from).map((x) => x.operation);
    expect(ops.slice(0, 4)).toEqual(["instant_json", "list", "list", "instant_json"]);
  });

  it("a re-key moves a copy the first listing lacks when the second listing has it, unverified (wave-1 review, rounds 1 and 2)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "second listing has it");
    const opened = await e.edit(w.alice, item.id);
    const oldDoc = e.sessions[0]?.externalId as string;
    const ids = await requestRekey(item.id);
    e.fake.failNext("instant_json", { status: 404, body: { error: "not found" } });
    omitFromListings(e.fake, oldDoc, 1);
    const r = await rekeyOf(e, ids);
    expect(r).toMatchObject({ rekeyed: 1, lost: 0, kept: 0 });
    expect(e.fake.documents.has(oldDoc)).toBe(false);
    const [old] = await rows(item.id);
    expect(old).toMatchObject({ id: opened.workingCopy.id, end_reason: "rekeyed" });
    const rekeyed = (await ends(e.deps, w.alice, item.id)).find((x) => x.detail?.reason === "rekeyed");
    expect(rekeyed?.detail).toMatchObject({ recentMarkupMayBeLost: true });
  });

  it("a copy found stored whose state cannot be read and whose export then fails is kept, not deleted (wave-1 review, round 2)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "404 then export 503");
    const opened = await e.edit(w.alice, item.id);
    const oldDoc = e.sessions[0]?.externalId as string;
    e.fake.annotate(oldDoc, { name: "unsaved" });
    const ids = await requestRekey(item.id);
    e.fake.failNext("instant_json", { status: 404, body: { error: "not found" } });
    e.fake.failNext("export", { status: 503 });
    expect(await rekeyOf(e, ids)).toMatchObject({ rekeyed: 0, lost: 0, kept: 1 });
    expect(e.fake.doc(oldDoc).annotations.map((x) => x.name)).toEqual(["unsaved"]);
    const [kept] = await rows(item.id);
    expect(kept).toMatchObject({ id: opened.workingCopy.id, state: "ready", end_reason: null });
  });

  it("a delete that keeps failing goes behind one not yet tried, in the access deletes too (wave-1 review, round 2)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "old document whose delete keeps failing");
    const b = await publishPdf(e.deps, w.alice, "old document not tried yet");
    await e.edit(w.alice, a.item.id);
    await e.edit(w.alice, b.item.id);
    const [docA, docB] = e.sessions.map((x) => x.externalId) as [string, string];
    e.fake.failNext("delete", { status: 503 });
    await rekeyOf(e, await requestRekey(a.item.id));
    // a's old document's delete failed more than two minutes ago: no longer holds the provider's turn.
    await t.handle.sql`UPDATE pdf_working_copies SET end_requested_at = now() - interval '3 minutes'
      WHERE end_reason = 'rekeyed' AND ended_at IS NULL`;
    e.fake.failNext("delete", { status: 503 });
    await rekeyOf(e, await requestRekey(b.item.id));
    // a's old document has failed three times; b's once.
    await t.handle.sql`UPDATE pdf_working_copies SET delete_attempts = 3 WHERE external_id = ${docA}`;
    const from = e.fake.requests.length;
    await purgeEndedWorkingCopies(e.deps, e.store, { limit: 1, reasons: ["rekeyed"] });
    const tried = e.fake.requests.slice(from).filter((r) => r.operation === "delete");
    expect(tried.map((r) => r.path.includes(docB))).toEqual([true]);
  });

  it("an open does not issue a session on a copy whose re-key was asked for after it looked (review of #25)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "asked during the open");
    const opened = await e.edit(w.alice, item.id);
    const oldDoc = e.sessions[0]?.externalId as string;
    e.fake.annotate(oldDoc, { name: "unsaved" });
    // Stale and idle, with markup: the open reads the copy's Instant JSON (is it clean?) between
    // its first look at the row and marking it in use. A sharing change asks for a move then.
    await addVersion(e.deps, w.alice, item.id, { bytes: pdf("v2"), mediaType: "application/pdf" });
    await age(opened.workingCopy.id);
    let asked = false;
    const store: WorkingCopyStore = {
      ...e.store,
      instantJson: async (id) => {
        if (!asked) {
          asked = true;
          await requestRekey(item.id);
        }
        return e.store.instantJson(id);
      },
    };
    const again = await e.edit(w.alice, item.id, { store });
    expect(e.sessions.slice(1).map((x) => x.externalId)).not.toContain(oldDoc);
    expect(again.workingCopy.id).not.toBe(opened.workingCopy.id);
    expect(e.fake.documents.has(oldDoc)).toBe(false);
  });

  it("an open that waited for another move answers busy once its wait is over, instead of starting a move then (review of the integrated branch)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const a = await publishPdf(e.deps, w.alice, "moved by another process");
    const b = await publishPdf(e.deps, w.alice, "waiting for its move at the open");
    const openedA = await e.edit(w.alice, a.item.id);
    await e.edit(w.alice, b.item.id);
    const docB = e.sessions[1]?.externalId as string;
    await requestRekey(b.item.id);
    // Another process's move holds the provider's turn and finishes during the open's poll sleep,
    // which is longer than the open's whole wait.
    await holdLease(openedA.workingCopy.id, "rekey");
    const finished = sleep(600).then(
      () => t.handle.sql`UPDATE pdf_working_copies
        SET lease_id = NULL, lease_until = NULL, lease_purpose = NULL WHERE id = ${openedA.workingCopy.id}`,
    );
    const uploads = e.fake.uploads;
    const opening = e.edit(w.alice, b.item.id, { waitMs: 300, pollMs: 1500 });
    const outcome = await opening.then(
      () => "opened",
      (err: unknown) => err,
    );
    await finished;
    expect(outcome).toBeInstanceOf(WorkingCopyConflictError);
    expect(outcome).toMatchObject({ reason: "busy" });
    expect(e.fake.uploads, "no move started after the wait").toBe(uploads);
    expect(e.fake.documents.has(docB)).toBe(true);
    expect((await rows(b.item.id)).find((r) => r.end_reason === null)?.rekey_requested_at).not.toBeNull();
  });

  it("an open whose session is dropped for a re-key asked for meanwhile answers busy once its wait is over, instead of starting the move then (review of the integrated branch, round 2)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "re-key asked during a slow session");
    const opened = await e.edit(w.alice, item.id);
    const oldDoc = e.sessions[0]?.externalId as string;
    const uploads = e.fake.uploads;
    let calls = 0;
    // A sharing change asks for a move while DWS makes the session, which answers after the
    // open's whole wait: the session is dropped, and the wait is over.
    const outcome = await e
      .edit(w.alice, item.id, {
        waitMs: 300,
        duringSession: async () => {
          if (calls++ === 0) {
            await requestRekey(item.id);
            await sleep(400);
          }
        },
      })
      .then(
        () => "opened",
        (err: unknown) => err,
      );
    expect(outcome).toBeInstanceOf(WorkingCopyConflictError);
    expect(outcome).toMatchObject({ reason: "busy" });
    expect(e.fake.uploads, "no move started after the wait").toBe(uploads);
    expect(e.fake.documents.has(oldDoc)).toBe(true);
    const [row] = await rows(item.id);
    expect(row).toMatchObject({ id: opened.workingCopy.id, state: "ready", end_reason: null });
    expect(row?.rekey_requested_at).not.toBeNull();
  });

  it("a re-key asked for while the session is being made: the open moves the copy and issues the session on the new document (review of #25)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "asked during the session");
    const opened = await e.edit(w.alice, item.id);
    const oldDoc = e.sessions[0]?.externalId as string;
    let calls = 0;
    const again = await e.edit(w.alice, item.id, {
      duringSession: async () => {
        if (calls++ === 0) await requestRekey(item.id);
      },
    });
    const last = e.sessions.at(-1)?.externalId as string;
    expect(last).not.toBe(oldDoc);
    expect(again.result).toEqual({ token: `token-for-${last}` });
    expect(again.workingCopy.id).not.toBe(opened.workingCopy.id);
    expect(e.fake.documents.has(oldDoc)).toBe(false);
  });
});

describe("a recheck ends a working copy only on agreeing evidence (C73, amended)", () => {
  /** A copy with unsaved markup that the editor failed to load once. */
  async function dirtyCopy(title: string) {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, title);
    const opened = await e.edit(w.alice, item.id);
    const doc = e.sessions[0]?.externalId as string;
    e.fake.annotate(doc, { name: "unsaved" });
    const lines: string[] = [];
    const recheck = () =>
      e.edit(w.alice, item.id, { recheck: true, log: (l) => lines.push(l), error: (l) => lines.push(l) });
    return { e, w, item, opened, doc, lines, recheck };
  }

  /** The copy was kept: same row and document, markup still there, session issued on it, nothing uploaded or ended. */
  async function expectKept(
    c: Awaited<ReturnType<typeof dirtyCopy>>,
    r: Awaited<ReturnType<typeof c.recheck>>,
  ) {
    expect((await rows(c.item.id)).map((x) => [x.id, x.state, x.end_reason])).toEqual([
      [c.opened.workingCopy.id, "ready", null],
    ]);
    expect(r.recheck).toBe("held");
    expect(r.workingCopy.id).toBe(c.opened.workingCopy.id);
    expect(c.e.sessions.at(-1)?.externalId, "the session is for the kept document").toBe(c.doc);
    expect(c.e.fake.uploads, "nothing uploaded again").toBe(1);
    expect(c.e.fake.doc(c.doc).annotations.map((a) => a.name)).toEqual(["unsaved"]);
    expect(await ends(c.e.deps, c.w.alice, c.item.id)).toEqual([]);
    expect(c.lines.join("\n")).toMatch(/hub: working copy recheck: provider=\w+ item=\S+ document held: /);
    expect(c.lines.join("\n")).not.toContain("unsaved markup is gone");
  }

  it("one listing that lacks the copy keeps it and issues the session: a second listing lists it", async () => {
    const c = await dirtyCopy("one listing omits");
    omitFromListings(c.e.fake, c.doc, 1);
    const r = await c.recheck();
    await expectKept(c, r);
    expect(c.e.fake.count("list"), "two listings").toBe(2);
    expect(c.lines.join("\n")).toContain("a second listing lists it");
  });

  it("two listings that lack it keep it when a direct read finds it", async () => {
    const c = await dirtyCopy("two listings omit");
    omitFromListings(c.e.fake, c.doc);
    const reads = c.e.fake.count("instant_json");
    const r = await c.recheck();
    await expectKept(c, r);
    expect(c.e.fake.count("instant_json"), "one direct read").toBe(reads + 1);
    expect(c.lines.join("\n")).toContain("a direct read found it");
  });

  it("two listings that lack it keep it when the direct read fails another way (an outage)", async () => {
    const c = await dirtyCopy("read outage");
    omitFromListings(c.e.fake, c.doc);
    c.e.fake.failNext("instant_json", { status: 503 });
    const r = await c.recheck();
    await expectKept(c, r);
    expect(c.lines.join("\n")).toContain("a direct read failed (unavailable)");
  });

  it("a listing that fails, or a second one that is partial, keeps it and issues the session", async () => {
    const c = await dirtyCopy("listing outage");
    c.e.fake.failNext("list", { status: 500 });
    // Before, a listing error refused the open; now the session is issued on the kept copy.
    const r = await c.recheck().catch((err: unknown) => ({ rejected: String(err) }));
    expect(r, "a listing outage still issues the session").toMatchObject({ recheck: "held" });
    await expectKept(c, r as Awaited<ReturnType<typeof c.recheck>>);
    expect(c.lines.join("\n")).toContain("the listing failed (unavailable)");

    const d = await dirtyCopy("second listing partial");
    let n = 0;
    d.e.fake.onListPage = (page) => {
      n++;
      const data = page.data.filter((x) => x.id !== d.doc);
      // The first listing lacks it; the second's count disagrees with its entries (partial).
      return { ...page, data, document_count: n === 1 ? data.length : data.length + 5 };
    };
    await expectKept(d, await d.recheck());
    expect(d.lines.join("\n")).toContain("a listing was partial");
  });

  it("ends it when two listings lack it and the direct read answers missing: by request, the purge finds it gone, and a fresh copy is made", async () => {
    const c = await dirtyCopy("truly gone");
    c.e.fake.documents.delete(c.doc);
    const deletes = c.e.fake.deletes;
    const r = await c.recheck();
    const [old, fresh] = await rows(c.item.id);
    expect(old).toMatchObject({ id: c.opened.workingCopy.id, end_reason: "missing_at_provider" });
    expect(old?.ended_at, "the purge completed the end").not.toBeNull();
    expect(c.e.fake.deletes, "the purge asked DWS to delete it (and DWS answered it was gone)").toBe(
      deletes + 1,
    );
    expect(r.recheck).toBe("missing");
    expect(r.created).toBe(true);
    expect(fresh).toMatchObject({ id: r.workingCopy.id, state: "ready" });
    expect(await ends(c.e.deps, c.w.alice, c.item.id)).toEqual([
      expect.objectContaining({
        detail: expect.objectContaining({ reason: "missing_at_provider", unsavedMarkupLost: true }),
      }),
    ]);
    expect(c.lines.join("\n")).toContain("unsaved markup is gone");
  });

  it("an end that loses markup is never committed without its audit row: a failed audit insert rolls the recheck's end back, and the next recheck ends it with the row (fix2-create-audit, S9)", async () => {
    const c = await dirtyCopy("gone, audit fails");
    c.e.fake.documents.delete(c.doc);
    const letThrough = await failEndAuditFor([c.item.id]);
    await expect(c.recheck()).rejects.toMatchObject({
      cause: expect.objectContaining({ message: expect.stringContaining("audit insert fails") }),
    });
    const [still] = await rows(c.item.id);
    expect(still, "the end rolled back with its audit row").toMatchObject({
      id: c.opened.workingCopy.id,
      end_reason: null,
      ended_at: null,
    });
    expect(await ends(c.e.deps, c.w.alice, c.item.id)).toEqual([]);
    expect(c.lines.join("\n"), "nothing said a loss that was not recorded").not.toContain(
      "unsaved markup is gone",
    );
    await letThrough();
    const r = await c.recheck();
    expect(r.recheck).toBe("missing");
    expect(await ends(c.e.deps, c.w.alice, c.item.id)).toEqual([
      expect.objectContaining({ detail: expect.objectContaining({ reason: "missing_at_provider" }) }),
    ]);
  });

  it("a copy ended as missing that DWS still stores is deleted, not left behind", async () => {
    const c = await dirtyCopy("missing but stored");
    omitFromListings(c.e.fake, c.doc);
    c.e.fake.failNext("instant_json", { status: 404 });
    const r = await c.recheck();
    expect(r.recheck).toBe("missing");
    expect(c.e.fake.documents.has(c.doc), "the purge deleted the document at DWS").toBe(false);
    expect((await rows(c.item.id))[0]).toMatchObject({ state: "ended", end_reason: "missing_at_provider" });
  });

  it("a copy a save holds is kept even when the evidence agrees it is missing: reported and audited as held", async () => {
    const c = await dirtyCopy("save holds it");
    omitFromListings(c.e.fake, c.doc);
    c.e.fake.failNext("instant_json", { status: 404 });
    await holdLease(c.opened.workingCopy.id, "save");
    const r = await c.recheck();
    await expectKept(c, r);
    expect(c.lines.join("\n")).toContain("a save or a re-key holds the copy");
    const edits = (await listItemAuditEvents(c.e.deps, c.w.alice, c.item.id)).entries.filter(
      (x) => x.action === "item.edit",
    );
    const audited = edits.map((x) => (x.detail as { recheck?: string }).recheck ?? null);
    expect(
      audited.filter((x) => x !== null),
      "the recheck's item.edit row",
    ).toEqual(["held"]);
  });

  it("a save that completes after the evidence was read keeps the copy: that evidence is about an older state", async () => {
    const c = await dirtyCopy("saved during recheck");
    omitFromListings(c.e.fake, c.doc);
    // The direct read answers 404 (a transient one: DWS still stores it), and before the hub acts
    // on it an editor saves the copy.
    const read = c.e.store.instantJson;
    c.e.store.instantJson = async () => {
      c.e.store.instantJson = read;
      await c.e.save(c.w.alice, c.item.id, c.opened.workingCopy.id);
      throw new ViewerProviderError(c.e.provider, "instant_json", "missing", 404, "not found");
    };
    const r = await c.recheck();
    await expectKept(c, r);
    expect(c.lines.join("\n")).toContain("saved or moved since");
  });

  it("a re-key that moves the copy while the recheck's listing is in flight: the session is for the copy it moved to", async () => {
    const c = await dirtyCopy("rekey during recheck");
    // The listing is answered with the old document in it. Before the hub reads the answer, a
    // sharing change asks for a re-key and the re-key completes: the old document is deleted at
    // DWS and its row has ended. The request is made here, during the listing, because a re-key
    // already requested when the editor opens is done before the recheck starts.
    const list = c.e.store.list;
    c.e.store.list = async () => {
      const answer = await list();
      c.e.store.list = list;
      await requestRekey(c.item.id);
      await rekeyWorkingCopies(c.e.deps, {
        store: c.e.store,
        maxDocuments: 100,
        sessionTtlMs: SESSION_TTL_MS,
        log: silent,
        error: silent,
      });
      return answer;
    };
    const r = await c.recheck();
    const [old, moved] = await rows(c.item.id);
    expect(old).toMatchObject({ id: c.opened.workingCopy.id, end_reason: "rekeyed" });
    expect(c.e.fake.documents.has(c.doc), "the re-key deleted the old document").toBe(false);
    expect(r.recheck).toBe("present");
    expect(r.workingCopy.id, "the copy the re-key moved to").toBe(moved?.id);
    expect(c.e.sessions.at(-1)?.externalId, "the session is for the new document").toBe(moved?.external_id);
    expect(c.lines.join("\n")).toContain("was moved or ended during the recheck; opening the current one");
  });

  it("a re-key asked for while the recheck's listing is in flight, while another move has the provider's turn: no session is asked for on the old document (review of the integrated branch)", async () => {
    const c = await dirtyCopy("rekey asked during recheck, provider busy");
    // Another copy on the provider is being moved, so this copy's move must wait its turn.
    const other = await publishPdf(c.e.deps, c.w.alice, "moved by another process during the recheck");
    const otherOpened = await c.e.edit(c.w.alice, other.item.id);
    await holdLease(otherOpened.workingCopy.id, "rekey");
    const sessionsBefore = c.e.sessions.length;
    // A sharing change asks for this copy's re-key while the recheck's listing is in flight.
    const list = c.e.store.list;
    c.e.store.list = async () => {
      const answer = await list();
      c.e.store.list = list;
      await requestRekey(c.item.id);
      return answer;
    };
    const outcome = await c.e
      .edit(c.w.alice, c.item.id, {
        recheck: true,
        waitMs: 300,
        log: (l) => c.lines.push(l),
        error: (l) => c.lines.push(l),
      })
      .then(
        () => "opened",
        (err: unknown) => err,
      );
    expect(
      c.e.sessions.slice(sessionsBefore).map((x) => x.externalId),
      "no session on the document whose re-key is asked for",
    ).not.toContain(c.doc);
    expect(outcome).toMatchObject({ name: "WorkingCopyConflictError", reason: "busy" });
    expect(c.e.fake.doc(c.doc).annotations.map((a) => a.name)).toEqual(["unsaved"]);
  });

  it("a re-key asked for while a recheck's listing outlasts the open's wait: the open starts no move after its deadline and answers busy (R51, C127)", async () => {
    const c = await dirtyCopy("rekey asked during a recheck past the deadline");
    const uploadsBefore = c.e.fake.uploads;
    const sessionsBefore = c.e.sessions.length;
    // The wait is 0 ms, so the deadline has passed by the time the listing answers: the listing
    // outlasted the wait. A sharing change asks for the re-key while the listing is in flight, and
    // no background move holds it: nothing else on the provider is moving.
    const list = c.e.store.list;
    c.e.store.list = async () => {
      const answer = await list();
      c.e.store.list = list;
      await requestRekey(c.item.id);
      return answer;
    };
    const outcome = await c.e
      .edit(c.w.alice, c.item.id, {
        recheck: true,
        waitMs: 0,
        log: (l) => c.lines.push(l),
        error: (l) => c.lines.push(l),
      })
      .then(
        () => "opened",
        (err: unknown) => err,
      );
    expect(c.e.fake.uploads - uploadsBefore, "the open started no move after its deadline").toBe(0);
    expect(outcome).toMatchObject({ name: "WorkingCopyConflictError", reason: "busy" });
    const [kept, ...others] = await rows(c.item.id);
    expect(others, "no new row").toEqual([]);
    expect(kept).toMatchObject({ id: c.opened.workingCopy.id, state: "ready", end_reason: null });
    expect(kept?.rekey_requested_at, "the re-key is still asked for, for the sweep").not.toBeNull();
    expect(c.e.sessions.length - sessionsBefore, "no session issued").toBe(0);
    expect(c.e.fake.doc(c.doc).annotations.map((a) => a.name)).toEqual(["unsaved"]);
  });

  it("a recheck that confirms the copy missing and ends it, past the open's wait, starts no move on a fresh copy asked to move meanwhile (R51, review round 1)", async () => {
    const c = await dirtyCopy("confirmed missing past the deadline, fresh copy asked to move");
    // DWS really lost the document: two listings lack it and a direct read answers 404.
    c.e.fake.documents.delete(c.doc);
    // While the open's purge deletes the ended copy, someone else opens a fresh copy and a sharing
    // change asks for its re-key; no background move holds it.
    let fresh: string | null = null;
    const store: WorkingCopyStore = {
      ...c.e.store,
      delete: async (id) => {
        if (id === c.doc && fresh === null) {
          const other = await c.e.edit(c.w.alice, c.item.id);
          fresh = other.workingCopy.id;
          await requestRekey(c.item.id);
        }
        return c.e.store.delete(id);
      },
    };
    const outcome = await c.e
      .edit(c.w.alice, c.item.id, {
        recheck: true,
        waitMs: 0,
        store,
        log: (l) => c.lines.push(l),
        error: (l) => c.lines.push(l),
      })
      .then(
        () => "opened",
        (err: unknown) => err,
      );
    expect(fresh, "the fresh copy was opened during the purge").not.toBeNull();
    const uploadsAfterFresh = 2; // the first copy's, the fresh copy's
    expect(c.e.fake.uploads, "the open started no move after its deadline").toBe(uploadsAfterFresh);
    expect(outcome).toMatchObject({ name: "WorkingCopyConflictError", reason: "busy" });
    const live = (await rows(c.item.id)).filter((r) => r.end_reason === null);
    expect(live.map((r) => r.id)).toEqual([fresh]);
    expect(live[0]?.rekey_requested_at, "the re-key is still asked for, for the sweep").not.toBeNull();
  });
});

describe("reconciliation and maintenance (C73)", () => {
  const reconcile = (e: Awaited<ReturnType<typeof env>>, lines: string[]) =>
    reconcileViewerDocuments(e.deps, e.store, { log: (l) => lines.push(l), error: (l) => lines.push(l) });
  /** A ready working copy, recorded before the next listing starts. */
  async function settledCopy(e: Awaited<ReturnType<typeof env>>, title: string) {
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, title);
    await e.edit(w.alice, item.id);
    const doc = e.sessions.at(-1)?.externalId as string;
    e.fake.annotate(doc, { name: "unsaved" });
    await t.handle
      .sql`UPDATE pdf_working_copies SET ready_at = now() - interval '1 minute' WHERE item_id = ${item.id}`;
    return { w, item, doc };
  }

  it("one listing that lacks a working copy does not end it: a second listing is taken even for one copy", async () => {
    const e = await env();
    const { w, item, doc } = await settledCopy(e, "reconcile one omits");
    omitFromListings(e.fake, doc, 1);
    const lines: string[] = [];
    const r = await reconcile(e, lines);
    expect((await rows(item.id))[0]).toMatchObject({ state: "ready", end_reason: null });
    expect(r.workingCopiesLost).toBe(0);
    expect(e.fake.count("list")).toBe(2);
    expect(await ends(e.deps, w.alice, item.id)).toEqual([]);
    expect(lines.join("\n")).toContain(
      `working copy document ${doc} held: the listing lacks it but a second listing lists it; kept`,
    );
  });

  it("two listings that lack it keep it when a direct read finds it", async () => {
    const e = await env();
    const { item, doc } = await settledCopy(e, "reconcile read finds");
    omitFromListings(e.fake, doc);
    const lines: string[] = [];
    const r = await reconcile(e, lines);
    expect((await rows(item.id))[0]).toMatchObject({ state: "ready", end_reason: null });
    expect(r.workingCopiesLost).toBe(0);
    expect(lines.join("\n")).toContain("a direct read found it; kept");
  });

  it("a working copy ended as missing that DWS still stores is deleted by the purge, not left as an unknown document", async () => {
    const e = await env();
    const { item, doc } = await settledCopy(e, "reconcile stored");
    omitFromListings(e.fake, doc, 2);
    e.fake.failNext("instant_json", { status: 404 });
    const lines: string[] = [];
    expect((await reconcile(e, lines)).workingCopiesLost).toBe(1);
    expect((await rows(item.id))[0]).toMatchObject({ end_reason: "missing_at_provider", ended_at: null });
    await e.maintain();
    expect(e.fake.documents.has(doc), "the purge deleted it at DWS").toBe(false);
    expect((await rows(item.id))[0]).toMatchObject({ state: "ended", end_reason: "missing_at_provider" });
    expect((await reconcile(e, lines)).unknownIds).toEqual([]);
  });

  it("a working copy a save holds is not ended, even when two listings and a direct read agree it is missing", async () => {
    const e = await env();
    const { w, item, doc } = await settledCopy(e, "reconcile lease");
    const [row] = await rows(item.id);
    await holdLease(row?.id as string, "save");
    omitFromListings(e.fake, doc, 2);
    e.fake.failNext("instant_json", { status: 404 });
    const lines: string[] = [];
    expect((await reconcile(e, lines)).workingCopiesLost).toBe(0);
    expect((await rows(item.id))[0]).toMatchObject({ state: "ready", end_reason: null });
    expect(await ends(e.deps, w.alice, item.id)).toEqual([]);
    expect(lines.join("\n")).toContain(
      `working copy document ${doc} held: the evidence says missing, but a save or a re-key holds it`,
    );
  });

  it("a save after the direct read keeps the working copy: that evidence is about an older state", async () => {
    const e = await env();
    const { w, item, doc } = await settledCopy(e, "reconcile saved since");
    const [row] = await rows(item.id);
    omitFromListings(e.fake, doc);
    // The direct read answers 404 (a transient one: DWS still stores it), and before the
    // reconciliation acts on it an editor saves the copy, clearing the save's lease.
    const read = e.store.instantJson;
    e.store.instantJson = async () => {
      e.store.instantJson = read;
      await e.save(w.alice, item.id, row?.id as string);
      throw new ViewerProviderError(e.provider, "instant_json", "missing", 404, "not found");
    };
    const lines: string[] = [];
    expect((await reconcile(e, lines)).workingCopiesLost).toBe(0);
    expect((await rows(item.id))[0]).toMatchObject({ state: "ready", end_reason: null });
    expect(e.fake.documents.has(doc)).toBe(true);
    expect(await ends(e.deps, w.alice, item.id)).toEqual([]);
    expect(lines.join("\n")).toContain("saved, moved or ended since; kept");
  });

  it("a working copy's second listing that contradicts the first stops unknown documents being deleted in that run (C60)", async () => {
    const e = await env();
    const { doc } = await settledCopy(e, "reconcile contradicted");
    const unknown = e.fake.addExternalDocument(new Date(Date.now() - 3_600_000));
    // One copy lacked: below the many-missing guard, so only the working copy's check lists again.
    omitFromListings(e.fake, doc, 1);
    const lines: string[] = [];
    const r = await reconcileViewerDocuments(e.deps, e.store, {
      deleteUnknown: true,
      unknownMinAgeMs: 0,
      log: (l) => lines.push(l),
      error: (l) => lines.push(l),
    });
    expect(r.secondListing, "the many-missing guard did not apply").toBeNull();
    expect(r.unknownIds).toEqual([unknown]);
    expect(r.unknownDeleted, "nothing deleted on a listing in doubt").toBe(0);
    expect(e.fake.documents.has(unknown)).toBe(true);
    expect(lines.join("\n")).toContain(
      "unknown documents are not deleted in this run: its two listings disagreed",
    );

    // The next run, whose listings agree, deletes it.
    const next = await reconcileViewerDocuments(e.deps, e.store, {
      deleteUnknown: true,
      unknownMinAgeMs: 0,
      log: silent,
    });
    expect(next.unknownDeleted).toBe(1);
    expect(e.fake.documents.has(unknown)).toBe(false);
  });

  it("a working copy's second listing that lists a cached copy the first lacked keeps that copy and stops unknown documents being deleted (C60)", async () => {
    const e = await env();
    const { w, item, doc } = await settledCopy(e, "reconcile cache contradicted");
    const cachedItem = await publishPdf(e.deps, w.alice, "reconcile cache listed second");
    await e.view(w.alice, cachedItem.item.id);
    const [cached] = await t.handle.sql<{ external_id: string }[]>`
      UPDATE viewer_documents SET uploaded_at = now() - interval '1 minute'
      WHERE item_id = ${cachedItem.item.id} AND provider = ${e.provider} RETURNING external_id`;
    const cachedDoc = cached?.external_id as string;
    const unknown = e.fake.addExternalDocument(new Date(Date.now() - 3_600_000));
    // The first listing lacks the cached copy and the working copy (two of two: below the
    // many-missing guard); the second, the working copy's, lists the cached copy again.
    let listing = 0;
    e.fake.onListPage = (page) => {
      const drop = [[doc, cachedDoc], [doc]][listing++] ?? [];
      const data = page.data.filter((d) => !drop.includes(d.id));
      return { ...page, data, document_count: data.length };
    };
    const lines: string[] = [];
    const r = await reconcileViewerDocuments(e.deps, e.store, {
      deleteUnknown: true,
      unknownMinAgeMs: 0,
      log: (l) => lines.push(l),
      error: (l) => lines.push(l),
    });
    expect(e.fake.count("list"), "the working copy's second listing").toBe(2);
    expect(r.secondListing, "the many-missing guard did not apply").toBeNull();
    expect(r.missing, "the cached copy the second listing lists is not marked missing").toBe(0);
    const [cachedRow] = await t.handle.sql<{ state: string }[]>`
      SELECT state FROM viewer_documents WHERE item_id = ${cachedItem.item.id} AND provider = ${e.provider}`;
    expect(cachedRow?.state).toBe("ready");
    expect((await rows(item.id))[0]).toMatchObject({ state: "ready", end_reason: null });
    expect(r.unknownDeleted, "nothing deleted on a listing in doubt").toBe(0);
    expect(e.fake.documents.has(unknown)).toBe(true);
    expect(lines.join("\n")).toContain(
      "unknown documents are not deleted in this run: its two listings disagreed",
    );
  });

  it("a working copy is never an unknown document, and one DWS lost is ended loudly", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const { item } = await publishPdf(e.deps, w.alice, "reconcile");
    await e.edit(w.alice, item.id);
    const doc = e.sessions[0]?.externalId as string;
    await t.handle
      .sql`UPDATE pdf_working_copies SET ready_at = now() - interval '1 minute' WHERE item_id = ${item.id}`;
    const errors: string[] = [];
    const first = await reconcileViewerDocuments(e.deps, e.store, {
      deleteUnknown: true,
      unknownMinAgeMs: 0,
      log: silent,
      error: (l) => errors.push(l),
    });
    expect(first.unknownIds).toEqual([]);
    expect(e.fake.documents.has(doc)).toBe(true);

    e.fake.documents.delete(doc);
    const second = await reconcileViewerDocuments(e.deps, e.store, {
      log: silent,
      error: (l) => errors.push(l),
    });
    expect(second.workingCopiesLost).toBe(1);
    // Ended by request: the next purge run completes it (DWS answers it is already gone).
    expect((await rows(item.id))[0]).toMatchObject({ end_reason: "missing_at_provider", ended_at: null });
    expect(errors.join("\n")).toContain("unsaved markup is gone");
    const m = await e.maintain();
    expect(m.purge).toMatchObject({ attempted: 1, alreadyGone: 1 });
    expect((await rows(item.id))[0]).toMatchObject({ state: "ended", end_reason: "missing_at_provider" });
  });

  it("reconciliation ends the copies it found lost with their audit rows, every one or none: a failed audit insert rolls all of them back (fix2-create-audit, S9)", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const one = await publishPdf(e.deps, w.alice, "lost one");
    const two = await publishPdf(e.deps, w.alice, "lost two");
    await e.edit(w.alice, one.item.id);
    await e.edit(w.alice, two.item.id);
    for (const it of [one, two]) {
      await t.handle
        .sql`UPDATE pdf_working_copies SET ready_at = now() - interval '1 minute' WHERE item_id = ${it.item.id}`;
    }
    for (const s of e.sessions) e.fake.documents.delete(s.externalId);
    // The second copy's audit row fails: neither end may stay.
    const letThrough = await failEndAuditFor([two.item.id]);
    const errors: string[] = [];
    await expect(
      reconcileViewerDocuments(e.deps, e.store, { log: silent, error: (l) => errors.push(l) }),
    ).rejects.toMatchObject({
      cause: expect.objectContaining({ message: expect.stringContaining("audit insert fails") }),
    });
    for (const it of [one, two]) {
      expect((await rows(it.item.id))[0], `${it.item.title} kept`).toMatchObject({ end_reason: null });
      expect(await ends(e.deps, w.alice, it.item.id)).toEqual([]);
    }
    expect(errors.join("\n")).not.toContain("unsaved markup is gone");
    await letThrough();
    const again = await reconcileViewerDocuments(e.deps, e.store, {
      log: silent,
      error: (l) => errors.push(l),
    });
    expect(again.workingCopiesLost).toBe(2);
    for (const it of [one, two]) {
      expect((await rows(it.item.id))[0]).toMatchObject({ end_reason: "missing_at_provider" });
      expect(await ends(e.deps, w.alice, it.item.id)).toHaveLength(1);
    }
  });

  it("ends clean idle copies, keeps idle copies with markup and copies in use, and retires abandoned creates", async () => {
    const e = await env();
    const w = await makeOrg(t.db, ["alice"]);
    const clean = await publishPdf(e.deps, w.alice, "clean");
    const dirty = await publishPdf(e.deps, w.alice, "dirty");
    const inUse = await publishPdf(e.deps, w.alice, "in use");
    const a = await e.edit(w.alice, clean.item.id);
    const b = await e.edit(w.alice, dirty.item.id);
    e.fake.annotate(e.sessions[1]?.externalId as string, { name: "unsaved" });
    await age(a.workingCopy.id);
    await age(b.workingCopy.id);
    // A create whose uploader died: a creating row with an expired lease.
    const third = await publishPdf(e.deps, w.alice, "abandoned");
    await t.handle.sql`
      INSERT INTO pdf_working_copies (id, org_id, item_id, provider, state, base_version_id, lease_id, lease_until, lease_purpose)
      SELECT gen_random_uuid(), org_id, id, ${e.provider}, 'creating', current_version_id,
             'gone', now() - interval '1 minute', 'create'
      FROM items WHERE id = ${third.item.id}`;

    const r = await e.maintain();
    expect(r.idleEnded).toBe(1);
    expect(r.retired).toBe(1);
    expect((await rows(clean.item.id))[0]).toMatchObject({ state: "ended", end_reason: "idle_clean" });
    expect((await rows(dirty.item.id))[0]).toMatchObject({ state: "ready", end_reason: null });
    expect((await rows(third.item.id))[0]).toMatchObject({ state: "ended", end_reason: "create_abandoned" });
    expect(inUse.item.id).toBeTruthy();
  });

  it("the clean state is the canonical hash of the Instant JSON, whatever the key order", () => {
    const one = bytes(JSON.stringify({ b: 1, a: { d: [1, 2], c: "x" } }));
    const two = bytes(JSON.stringify({ a: { c: "x", d: [1, 2] }, b: 1 }));
    expect(instantStateSha256(one)).toBe(instantStateSha256(two));
    expect(instantStateSha256(one)).not.toBe(instantStateSha256(bytes(JSON.stringify({ b: 2 }))));
  });
});

describe("viewer:reconcile by hand", () => {
  const coreDir = fileURLToPath(new URL("..", import.meta.url));
  const tsx = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));
  /** Runs the command as a child process (not spawnSync: the fake DWS answers from this process). */
  function runReconcile(env: Record<string, string>) {
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const k of ["DATABASE_URL", "DWS_API_KEY", "DWS_API_URL", "DWS_ACCOUNT_DEDICATED"])
      delete childEnv[k];
    Object.assign(childEnv, env);
    return new Promise<{ code: number | null; stdout: string; stderr: string }>((ok) => {
      const child = spawn(tsx, ["src/cli/reconcile-viewer-documents.ts"], { cwd: coreDir, env: childEnv });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d: Buffer) => {
        stdout += d.toString("utf8");
      });
      child.stderr.on("data", (d: Buffer) => {
        stderr += d.toString("utf8");
      });
      child.on("close", (code) => ok({ code, stdout, stderr }));
    });
  }

  /**
   * Its own database (the command works on provider "dws", which no other test here uses): one
   * working copy, recorded before the listing, that every listing lacks and whose direct read
   * answers 404 although DWS still stores it.
   */
  async function confirmedMissing(own: Awaited<ReturnType<typeof createTestDatabase>>) {
    const fake = await startFakeDws();
    fakes.push(fake);
    const client = new DwsViewerClient({ apiKey: fake.apiKey, baseUrl: fake.url, timeoutMs: 5_000 });
    const deps: CoreDeps = { ...memoryDeps(own.db), viewerStore: client };
    const w = await makeOrg(own.db, ["alice"]);
    const { item } = await publishPdf(deps, w.alice, "reconciled by hand");
    const opened = await openWorkingCopy(deps, w.alice, item.id, {
      store: client,
      maxDocuments: 100,
      maxWorkingCopies: 2,
      sessionTtlMs: SESSION_TTL_MS,
      dataClasses: ["working", "confidential"],
      log: silent,
      error: silent,
      session: async () => ({}),
    });
    const [row] = await own.sql<{ external_id: string }[]>`
      UPDATE pdf_working_copies SET ready_at = now() - interval '1 minute'
      WHERE id = ${opened.workingCopy.id} RETURNING external_id`;
    const doc = row?.external_id as string;
    omitFromListings(fake, doc);
    fake.failNext("instant_json", { status: 404 });
    return { fake, id: opened.workingCopy.id, doc };
  }

  it("finishes the ends it asks for: a working copy confirmed missing that DWS still stores is deleted in the same run", async () => {
    const own = await createTestDatabase();
    try {
      const { fake, id, doc } = await confirmedMissing(own);
      // Older ends the scheduled maintenance has not reached (more than one purge batch): the
      // command finishes its own end, not theirs.
      await own.sql`
        INSERT INTO pdf_working_copies (id, org_id, item_id, provider, state, base_version_id,
                                        end_requested_at, end_reason)
        SELECT gen_random_uuid(), org_id, item_id, provider, 'creating', base_version_id,
               now() - interval '1 hour', 'discarded'
        FROM pdf_working_copies, generate_series(1, 100) AS n WHERE pdf_working_copies.id = ${id}`;

      const run = await runReconcile({
        DATABASE_URL: own.url,
        DWS_API_KEY: fake.apiKey,
        DWS_API_URL: fake.url,
      });
      expect(run.stderr).toContain("its unsaved markup is gone");
      expect(run.code).toBe(0);
      const [after] = await own.sql<{ state: string; end_reason: string; ended_at: Date | null }[]>`
        SELECT state, end_reason, ended_at FROM pdf_working_copies WHERE id = ${id}`;
      expect(after).toMatchObject({ state: "ended", end_reason: "missing_at_provider" });
      expect(after?.ended_at, "ended in the same run, not left pending").not.toBeNull();
      expect(fake.documents.has(doc), "the document DWS still stored is deleted").toBe(false);
      expect(run.stdout).toContain("viewer:reconcile: working copies purged: attempted=1 deleted=1");
      expect(run.stdout + run.stderr).not.toContain(fake.apiKey);
    } finally {
      await own.drop();
    }
  }, 60_000);

  it("fails when a working copy it ended could not have its document deleted", async () => {
    const own = await createTestDatabase();
    try {
      const { fake, id, doc } = await confirmedMissing(own);
      fake.failNext("delete", { status: 503 });

      const run = await runReconcile({
        DATABASE_URL: own.url,
        DWS_API_KEY: fake.apiKey,
        DWS_API_URL: fake.url,
      });
      expect(run.code, "a run that leaves its own end pending is a failed run").toBe(1);
      expect(run.stdout).toContain(
        "viewer:reconcile: working copies purged: attempted=1 deleted=0 alreadyGone=0 failed=1",
      );
      expect(run.stderr).toContain(
        "1 of the 1 working copies this run ended still wait for their document's delete",
      );
      const [after] = await own.sql<{ ended_at: Date | null }[]>`
        SELECT ended_at FROM pdf_working_copies WHERE id = ${id}`;
      expect(after?.ended_at).toBeNull();
      expect(fake.documents.has(doc)).toBe(true);
    } finally {
      await own.drop();
    }
  }, 60_000);
});
