// Narrowing an item's sharing revokes its viewer copies ("revoke on removal"): a DWS session
// token cannot be revoked and works until it
// expires, so removing a person's grant, or turning the organisation link off, deletes the
// item's DWS copies after commit, and every outstanding token on them stops working. Role
// changes, new grants and agent grants leave the copies alone. Against the fake DWS. An upload
// "in flight" is one held at the fake's `holdUpload` barrier, not one given time to start.
import { describe, expect, it } from "vitest";
import {
  type CoreDeps,
  createAgentToken,
  DwsViewerClient,
  listItemAuditEvents,
  NotFoundError,
  openViewerDocument,
  publishItem,
  purgeViewerDocuments,
  removeGrant,
  setGrant,
  setLinkMode,
  type UserPrincipal,
  updateSharing,
} from "../src/index.js";
import { type FakeDws, startFakeDws } from "./fake-dws.js";
import { bytes, makeOrg, memoryDeps, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

const silent = () => {};
const pdf = (n: string) => bytes(`%PDF-1.7\n% ${n}\n%%EOF\n`);

/** Deps with the viewer wired, as the hub builds them when DWS is configured. */
const viewerDeps = (c: DwsViewerClient): CoreDeps => ({ ...memoryDeps(t.db), viewerStore: c });

function open(deps: CoreDeps, who: UserPrincipal, itemId: string, c: DwsViewerClient) {
  return openViewerDocument(deps, who, itemId, null, {
    store: c,
    maxDocuments: 100,
    protectOpenedWithinMs: 0,
    dataClasses: ["working", "confidential"],
    log: silent,
    pollMs: 20,
    session: (externalId) =>
      c.createSession({
        allowed_documents: [{ document_id: externalId, permissions: ["read"] }],
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
  });
}

/** The document id the provider's last session was issued for. */
const lastSessionDocument = (f: FakeDws) =>
  (f.sessions.at(-1)?.json as { allowed_documents: { document_id: string }[] } | undefined)
    ?.allowed_documents[0]?.document_id;

const rowsFor = (itemId: string) =>
  t.handle.sql<
    {
      state: string;
      external_id: string | null;
      delete_reason: string | null;
      delete_attempts: number;
      delete_requested: boolean;
    }[]
  >`
    SELECT state, external_id, delete_reason, delete_attempts, delete_requested_at IS NOT NULL AS delete_requested
    FROM viewer_documents WHERE item_id = ${itemId} ORDER BY created_at, id`;

/** Alice owns a PDF shared with Bob and Carol as viewers; Bob has opened it. */
async function sharedAndOpened(deps: CoreDeps, f: FakeDws, c: DwsViewerClient) {
  const w = await makeOrg(t.db, ["alice", "bob", "carol"]);
  const { item } = await publishItem(deps, w.alice, {
    kind: "pdf",
    title: "shared",
    bytes: pdf(`shared-${Math.random()}`),
    mediaType: "application/pdf",
  });
  for (const who of [w.bob, w.carol]) {
    await setGrant(deps, w.alice, item.id, {
      principalType: "user",
      principalId: who.userId,
      role: "viewer",
    });
  }
  const opened = await open(deps, w.bob, item.id, c);
  expect(opened.uploaded).toBe(true);
  const copy = lastSessionDocument(f) as string;
  expect(f.documents.has(copy)).toBe(true);
  return { w, item, copy };
}

async function withOwnFake(run: (f: FakeDws, c: DwsViewerClient) => Promise<void>) {
  const own = await startFakeDws();
  const c = new DwsViewerClient({ apiKey: own.apiKey, baseUrl: own.url, timeoutMs: 5_000 });
  try {
    await run(own, c);
  } finally {
    own.holdUpload = null;
    await own.stop();
  }
}

/** A promise and the function that resolves it. */
function barrier() {
  let open = () => {};
  const opened = new Promise<void>((r) => {
    open = r;
  });
  return { open, opened };
}

/**
 * Holds the first upload that reaches the fake DWS until `release` is called; later uploads
 * pass. `held` resolves once that first upload has arrived (and been counted).
 */
function holdFirstUpload(f: FakeDws) {
  const held = barrier();
  const release = barrier();
  let arrived = 0;
  f.holdUpload = async () => {
    if (arrived++ > 0) return;
    held.open();
    await release.opened;
  };
  return { held: held.opened, release: release.open };
}

/**
 * Which came first: the first upload held at the fake DWS, or the open settling without it.
 * Bounded, so an open that never uploads fails on the caller's assertion, not on the timeout.
 */
async function firstUploadOrSettled(held: Promise<void>, opening: Promise<unknown>) {
  let bound: ReturnType<typeof setTimeout> | undefined;
  const first = await Promise.race([
    held.then(() => "held" as const),
    opening.then(
      () => "settled" as const,
      () => "settled" as const,
    ),
    new Promise<"timeout">((resolve) => {
      bound = setTimeout(() => resolve("timeout"), 10_000);
    }),
  ]);
  clearTimeout(bound);
  return first;
}

/**
 * Waits, within its own bound, for the open to settle either way, so an open that a failed
 * assertion left running does not reach the fake or the database after the fake is stopped.
 * Never throws: a failure already on its way out of the test stays the one reported.
 */
async function settleWithin(opening: Promise<unknown>, ms: number): Promise<void> {
  let bound: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    opening.then(
      () => {},
      () => {},
    ),
    new Promise<void>((resolve) => {
      bound = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(bound);
}

describe("removing a person's grant", () => {
  it("deletes the item's DWS copy that person's session is bound to, marked access_revoked, and audits the count", () =>
    withOwnFake(async (own, c) => {
      const deps = viewerDeps(c);
      const { w, item, copy } = await sharedAndOpened(deps, own, c);

      expect(
        await removeGrant(deps, w.alice, item.id, { principalType: "user", principalId: w.bob.userId }),
      ).toBe(true);
      expect(own.documents.has(copy)).toBe(false);
      expect((await rowsFor(item.id)).map((r) => [r.state, r.external_id, r.delete_reason])).toEqual([
        ["deleted", copy, "access_revoked"],
      ]);
      const audit = await listItemAuditEvents(deps, w.alice, item.id);
      expect(audit.entries.find((e) => e.action === "grant.remove")?.detail).toMatchObject({
        principalId: w.bob.userId,
        viewerDocumentsRevoked: 1,
      });
      await expect(open(deps, w.bob, item.id, c)).rejects.toBeInstanceOf(NotFoundError);
    }));

  it("someone who still has a grant opens again afterwards: one more upload and a session on the new copy", () =>
    withOwnFake(async (own, c) => {
      const deps = viewerDeps(c);
      const { w, item, copy } = await sharedAndOpened(deps, own, c);
      await updateSharing(deps, w.alice, item.id, { removePeople: ["bob@example.test"] });
      expect(own.documents.has(copy)).toBe(false);
      const uploadsBefore = own.uploads;

      const again = await open(deps, w.carol, item.id, c);
      expect(again.uploaded).toBe(true);
      expect(own.uploads).toBe(uploadsBefore + 1);
      const fresh = lastSessionDocument(own) as string;
      expect(fresh).not.toBe(copy);
      expect(own.documents.has(fresh)).toBe(true);
      expect((await rowsFor(item.id)).map((r) => [r.state, r.delete_reason])).toEqual([
        ["deleted", "access_revoked"],
        ["ready", null],
      ]);
    }));

  it("a provider failure on the delete leaves the removal committed and the row pending for the scheduled purge", () =>
    withOwnFake(async (own, c) => {
      const deps = viewerDeps(c);
      const { w, item, copy } = await sharedAndOpened(deps, own, c);
      own.failNext("delete", { status: 503 });

      expect(
        await removeGrant(deps, w.alice, item.id, { principalType: "user", principalId: w.bob.userId }),
      ).toBe(true);
      await expect(open(deps, w.bob, item.id, c)).rejects.toBeInstanceOf(NotFoundError);
      expect(own.documents.has(copy)).toBe(true);
      expect(await rowsFor(item.id)).toEqual([
        expect.objectContaining({
          state: "ready",
          delete_requested: true,
          delete_reason: "access_revoked",
          delete_attempts: 1,
        }),
      ]);
      // The scheduled purge's run.
      expect(await purgeViewerDocuments(deps, c)).toMatchObject({ deleted: 1, failed: 0 });
      expect(own.documents.has(copy)).toBe(false);
      expect((await rowsFor(item.id)).map((r) => r.state)).toEqual(["deleted"]);
    }));

  it("an upload in flight when the grant is removed leaves no copy from it at the provider", () =>
    withOwnFake(async (own, c) => {
      const deps = viewerDeps(c);
      const w = await makeOrg(t.db, ["alice", "bob", "carol"]);
      const { item } = await publishItem(deps, w.alice, {
        kind: "pdf",
        title: "mid-upload",
        bytes: pdf("mid-upload"),
        mediaType: "application/pdf",
      });
      for (const who of [w.bob, w.carol]) {
        await setGrant(deps, w.alice, item.id, {
          principalType: "user",
          principalId: who.userId,
          role: "viewer",
        });
      }
      const upload = holdFirstUpload(own);
      const opening = open(deps, w.carol, item.id, c);
      opening.catch(() => {}); // settled below; keep an early rejection from going unhandled
      try {
        expect(
          await firstUploadOrSettled(upload.held, opening),
          "Carol's first upload reached DWS before the removal",
        ).toBe("held");
        await removeGrant(deps, w.alice, item.id, { principalType: "user", principalId: w.bob.userId });
      } finally {
        upload.release();
        // Before withOwnFake stops the fake, whatever failed above.
        await settleWithin(opening, 10_000);
      }
      const opened = await opening;

      // The in-flight copy lost its row and was deleted as an orphan; Carol, who still has
      // access, got a session on a copy uploaded after the removal.
      expect(own.uploads, "the copy in flight at the removal is not used: one more upload after it").toBe(2);
      const fresh = lastSessionDocument(own) as string;
      expect([...own.documents.keys()]).toEqual([fresh]);
      expect(opened.uploaded).toBe(true);
      const rows = await rowsFor(item.id);
      expect(rows.map((r) => [r.state, r.delete_reason]).sort()).toEqual([
        ["deleted", "access_revoked"],
        ["deleted", "orphaned_upload"],
        ["ready", null],
      ]);
      expect(rows.find((r) => r.state === "ready")?.external_id).toBe(fresh);
    }));

  it("the person removed while their own open's upload is in flight is refused before any session, as if the removal had come first", () =>
    withOwnFake(async (own, c) => {
      const deps = viewerDeps(c);
      const w = await makeOrg(t.db, ["alice", "bob"]);
      const { item } = await publishItem(deps, w.alice, {
        kind: "pdf",
        title: "removed-mid-open",
        bytes: pdf("removed-mid-open"),
        mediaType: "application/pdf",
      });
      await setGrant(deps, w.alice, item.id, {
        principalType: "user",
        principalId: w.bob.userId,
        role: "viewer",
      });
      // Bob's open passes its access check and its first upload is held at DWS.
      const upload = holdFirstUpload(own);
      const opening = open(deps, w.bob, item.id, c);
      opening.catch(() => {}); // settled below; keep an early rejection from going unhandled
      try {
        expect(
          await firstUploadOrSettled(upload.held, opening),
          "Bob's first upload reached DWS before the removal",
        ).toBe("held");
        await removeGrant(deps, w.alice, item.id, { principalType: "user", principalId: w.bob.userId });
      } finally {
        upload.release();
        // Before withOwnFake stops the fake, whatever failed above.
        await settleWithin(opening, 10_000);
      }

      await expect(opening).rejects.toBeInstanceOf(NotFoundError);
      expect(own.sessions).toEqual([]);
      // What it cost: the in-flight copy lost its row and was deleted; the open's retry is
      // refused under the item lock before it reserves anything (fix-viewer-revoke), so nothing
      // more is uploaded and nothing is left at DWS.
      expect(own.uploads, "the retry after the removal uploads nothing").toBe(1);
      expect(own.documents.size).toBe(0);
      // The same refusal a fresh open gets now.
      await expect(open(deps, w.bob, item.id, c)).rejects.toBeInstanceOf(NotFoundError);
      expect(own.sessions).toEqual([]);
      const audit = await listItemAuditEvents(deps, w.alice, item.id);
      const opens = audit.entries.filter((e) => e.action === "item.open");
      expect(opens.map((e) => [e.outcome, e.reason])).toEqual([
        ["denied", "no_access"],
        ["denied", "no_access"],
      ]);
      expect(opens[1]?.detail).toEqual(opens[0]?.detail);
    }));
});

describe("turning the organisation link off", () => {
  it("deletes the copy opened through the link, marked access_revoked, and audits the count", () =>
    withOwnFake(async (own, c) => {
      const deps = viewerDeps(c);
      const w = await makeOrg(t.db, ["alice", "bob"]);
      const { item } = await publishItem(deps, w.alice, {
        kind: "pdf",
        title: "link",
        bytes: pdf("link"),
        mediaType: "application/pdf",
      });
      await setLinkMode(deps, w.alice, item.id, { mode: "organisation", role: "viewer" });
      await open(deps, w.bob, item.id, c); // Bob has no grant: the link lets him in
      const copy = lastSessionDocument(own) as string;
      expect(own.documents.has(copy)).toBe(true);

      await setLinkMode(deps, w.alice, item.id, { mode: "restricted" });
      expect(own.documents.has(copy)).toBe(false);
      expect((await rowsFor(item.id)).map((r) => [r.state, r.delete_reason])).toEqual([
        ["deleted", "access_revoked"],
      ]);
      const audit = await listItemAuditEvents(deps, w.alice, item.id);
      expect(
        audit.entries
          .filter((e) => e.action === "item.link_mode")
          .map((e) => e.detail.viewerDocumentsRevoked),
      ).toEqual([1, undefined]); // newest first: the switch off, then the switch on
      await expect(open(deps, w.bob, item.id, c)).rejects.toBeInstanceOf(NotFoundError);
    }));
});

describe("changes that keep everyone's view", () => {
  it("a role change, a link role change, a new grant and removing an agent's grant leave the copy alone", () =>
    withOwnFake(async (own, c) => {
      const deps = viewerDeps(c);
      const { w, item, copy } = await sharedAndOpened(deps, own, c);
      const agent = await createAgentToken(t.db, w.alice, {
        name: "nuri",
        scopes: ["read"],
        kind: "service",
      });

      await setGrant(deps, w.alice, item.id, {
        principalType: "user",
        principalId: w.bob.userId,
        role: "commenter",
      });
      await setLinkMode(deps, w.alice, item.id, { mode: "organisation", role: "viewer" });
      await setLinkMode(deps, w.alice, item.id, { mode: "organisation", role: "commenter" });
      await setGrant(deps, w.alice, item.id, {
        principalType: "agent",
        principalId: agent.agentId,
        role: "viewer",
      });
      await updateSharing(deps, w.alice, item.id, {
        people: [{ email: "erin@example.test", role: "viewer" }],
      });
      expect(
        await removeGrant(deps, w.alice, item.id, { principalType: "agent", principalId: agent.agentId }),
      ).toBe(true);

      expect(own.documents.has(copy)).toBe(true);
      expect(own.deletes).toBe(0);
      expect(await rowsFor(item.id)).toEqual([
        expect.objectContaining({ state: "ready", external_id: copy, delete_requested: false }),
      ]);
      const reopened = await open(deps, w.bob, item.id, c);
      expect(reopened.uploaded).toBe(false);
      const audit = await listItemAuditEvents(deps, w.alice, item.id);
      expect(audit.entries.find((e) => e.action === "grant.remove")?.detail).not.toHaveProperty(
        "viewerDocumentsRevoked",
      );
    }));
});
