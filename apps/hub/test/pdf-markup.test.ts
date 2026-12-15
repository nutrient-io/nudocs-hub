// PDF markup through the hub, against a fake DWS (CI never calls
// DWS, C41): the edit session route (editors and owners only, people only, `read`, `write`,
// `download` on the working copy and never on a version's copy), save, a stale save, discard,
// a re-key when an editor is removed, the cap, and that no token reaches a response body other
// than the session's own, the audit or the log.

import { DwsViewerClient } from "@artifact-hub/core";
import { type FakeDws, startFakeDws } from "@artifact-hub/core/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { COMPARE_WINDOW_MS, COMPARES_PER_WINDOW } from "../src/app.js";
import { PerCallerRate } from "../src/people.js";
import {
  devAgent,
  email,
  type Hub,
  json,
  makeHub,
  multipart,
  PDF_BYTES,
  publishHtml,
  session,
  useTestDatabase,
} from "./helpers.js";

const t = useTestDatabase();

let fake: FakeDws;
beforeAll(async () => {
  fake = await startFakeDws();
});
afterAll(async () => {
  await fake.stop();
});
// The file shares one database and the provider name `dws`: every test starts with no live
// working copies or cached copies, so the caps of one test are not filled by another's. The
// rows are ended without a delete at the fake, so the fake's documents are dropped with them:
// otherwise its own limit (10, as on Free) fills after ten tests.
beforeEach(async () => {
  fake.documents.clear();
  await t.handle.sql`
    UPDATE pdf_working_copies
    SET state = 'ended', ended_at = now(), end_requested_at = COALESCE(end_requested_at, now()),
        end_reason = COALESCE(end_reason, 'test_reset'), lease_id = NULL, lease_until = NULL, lease_purpose = NULL
    WHERE ended_at IS NULL`;
  await t.handle.sql`
    UPDATE viewer_documents
    SET state = 'deleted', deleted_at = now(), lease_id = NULL, lease_until = NULL,
        delete_requested_at = COALESCE(delete_requested_at, now()),
        delete_reason = COALESCE(delete_reason, 'test_reset')
    WHERE deleted_at IS NULL`;
});

function hubWith(f: FakeDws, env: Record<string, string> = {}, extra: Parameters<typeof makeHub>[2] = {}) {
  const lines: string[] = [];
  const push = (l: string) => lines.push(String(l));
  const client = new DwsViewerClient({ apiKey: f.apiKey, baseUrl: f.url, timeoutMs: 5_000 });
  const hub = makeHub(
    t.db,
    { DWS_API_KEY: f.apiKey, ...env },
    { dws: client, log: { log: push, warn: push, error: push }, ...extra },
  );
  return { hub, client, lines };
}

async function publishPdf(hub: Hub, who: string, title = "Report") {
  const res = await hub.app.request(
    "/api/items",
    multipart({ kind: "pdf", title, file: new Blob([PDF_BYTES]) }, session(who)),
  );
  if (res.status !== 201) throw new Error(`publish failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as { item: { id: string; current_version_id: string } };
}

async function share(hub: Hub, owner: string, itemId: string, body: unknown) {
  const res = await hub.app.request(`/api/items/${itemId}/share`, json("POST", body, session(owner)));
  if (res.status !== 200) throw new Error(`share failed: ${res.status} ${await res.text()}`);
}

const editSession = (hub: Hub, itemId: string, headers: Record<string, string>) => {
  const prefix = "X-Dev-Agent" in headers ? "/api/cli" : "/api";
  return hub.app.request(`${prefix}/items/${itemId}/edit-session`, { method: "POST", headers });
};

const save = (hub: Hub, itemId: string, headers: Record<string, string>, body: unknown) => {
  const prefix = "X-Dev-Agent" in headers ? "/api/cli" : "/api";
  return hub.app.request(`${prefix}/items/${itemId}/working-copy/save`, json("POST", body, headers));
};

type EditGrant = {
  item_id: string;
  created: boolean;
  working_copy: {
    id: string;
    base_version_id: string;
    base_version_number: number;
    current_version_id: string;
    stale: boolean;
    saves: number;
  };
  session: { token: string };
  expires_at: string;
};

async function audit(hub: Hub, owner: string, itemId: string) {
  const res = await hub.app.request(`/api/items/${itemId}/audit`, { headers: session(owner) });
  return (
    (await res.json()) as {
      events: { action: string; outcome: string; reason: string | null; detail: Record<string, unknown> }[];
    }
  ).events;
}

/** The document the newest session request was for. */
function lastDocument(): string {
  const body = fake.sessions.at(-1)?.json as { allowed_documents?: { document_id: string }[] } | undefined;
  const id = body?.allowed_documents?.[0]?.document_id;
  if (!id) throw new Error("no session request yet");
  return id;
}

/** The permissions DWS was asked for, per session request after `from`. */
const askedFor = (from: number) =>
  fake.sessions
    .slice(from)
    .map(
      (r) => (r.json as { allowed_documents: { permissions: string[] }[] }).allowed_documents[0]?.permissions,
    );

describe("POST /api/items/:id/edit-session", () => {
  it("the viewer's recheck does not use up the editor's: each has its own 30-second window (wave-1 review)", async () => {
    const { hub, lines } = hubWith(fake);
    const owner = email("owner");
    const { item } = await publishPdf(hub, owner);
    const viewed = await hub.app.request(
      `/api/items/${item.id}/versions/current/viewer-session`,
      json("POST", { recheck: true }, session(owner)),
    );
    expect(viewed.status).toBe(200);
    expect((await editSession(hub, item.id, session(owner))).status).toBe(200);
    const listsBefore = fake.requests.filter((r) => r.operation === "list").length;
    const edited = await hub.app.request(
      `/api/items/${item.id}/edit-session`,
      json("POST", { recheck: true }, session(owner)),
    );
    expect(edited.status).toBe(200);
    // The editor's recheck ran: it listed, and nothing says it was skipped.
    expect(fake.requests.filter((r) => r.operation === "list").length).toBeGreaterThan(listsBefore);
    expect(lines.filter((x) => x.includes("recheck skipped"))).toEqual([]);
  });

  it("gives editors and owners a read, write and download session on one shared working copy, and nothing personal to DWS", async () => {
    const { hub, lines } = hubWith(fake);
    const owner = email("owner");
    const editor = email("editor");
    const { item } = await publishPdf(hub, owner);
    await share(hub, owner, item.id, { people: [{ email: editor, role: "editor" }] });
    const sessionsBefore = fake.sessions.length;
    const uploadsBefore = fake.uploads;

    const a = await editSession(hub, item.id, session(owner));
    expect(a.status).toBe(200);
    expect(a.headers.get("cache-control")).toBe("no-store");
    const ga = (await a.json()) as EditGrant;
    expect(ga).toMatchObject({
      item_id: item.id,
      created: true,
      working_copy: {
        base_version_id: item.current_version_id,
        base_version_number: 1,
        stale: false,
        saves: 0,
      },
    });
    const b = (await (await editSession(hub, item.id, session(editor))).json()) as EditGrant;
    expect(b.created).toBe(false);
    expect(b.working_copy.id).toBe(ga.working_copy.id);
    expect(fake.uploads - uploadsBefore).toBe(1);

    expect(askedFor(sessionsBefore)).toEqual([
      ["read", "write", "download"],
      ["read", "write", "download"],
    ]);
    for (const r of fake.sessions.slice(sessionsBefore)) {
      expect(Object.keys(r.json as object).sort()).toEqual(["allowed_documents", "exp"]);
    }

    // The version's own copy stays read-only for the same owner.
    const v = await hub.app.request(`/api/items/${item.id}/versions/current/viewer-session`, {
      method: "POST",
      headers: session(owner),
    });
    expect(v.status).toBe(200);
    expect(askedFor(sessionsBefore).at(-1)).toEqual(["read"]);

    const events = await audit(hub, owner, item.id);
    const edits = events.filter((e) => e.action === "item.edit");
    expect(edits.map((e) => [e.outcome, e.detail.permissions])).toEqual([
      ["allowed", ["read", "write", "download"]],
      ["allowed", ["read", "write", "download"]],
    ]);
    const everything = JSON.stringify(events) + lines.join("\n");
    for (const tok of fake.issuedTokens) expect(everything).not.toContain(tok);
    expect(everything).not.toContain(fake.apiKey);
  });

  it("records `renewal: true` only for a request naming the person's own session on the copy by its session_ref, once (review of #26)", async () => {
    const { hub } = hubWith(fake);
    const owner = email("owner");
    const editor = email("editor");
    const { item } = await publishPdf(hub, owner, "Renewals");
    await share(hub, owner, item.id, { people: [{ email: editor, role: "editor" }] });
    const renew = async (who: string, ref?: string) => {
      const res = await hub.app.request(
        `/api/items/${item.id}/edit-session`,
        json("POST", { renewal: true, ...(ref ? { session_ref: ref } : {}) }, session(who)),
      );
      expect(res.status).toBe(200);
      return (await res.json()) as { session_ref: string; renewal: boolean };
    };
    const first = (await (await editSession(hub, item.id, session(owner))).json()) as { session_ref: string };
    expect(first.session_ref).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    const renewed = await renew(owner, first.session_ref);
    const twice = await renew(owner, first.session_ref);
    const notHis = await renew(editor, renewed.session_ref);
    const noRef = await renew(editor);
    expect([renewed, twice, notHis, noRef].map((r) => r.renewal)).toEqual([true, false, false, false]);
    const rows = (await audit(hub, owner, item.id))
      .filter((e) => e.action === "item.edit" && e.outcome === "allowed")
      .reverse()
      .map((e) => e.detail.renewal ?? false);
    expect(rows).toEqual([false, true, false, false, false]);
  });

  it("refuses viewers and commenters (403), people without access (404), agent tokens (403) and other kinds (400), asking DWS nothing", async () => {
    const { hub } = hubWith(fake);
    const owner = email("owner");
    const viewer = email("viewer");
    const commenter = email("commenter");
    const { item } = await publishPdf(hub, owner);
    await share(hub, owner, item.id, {
      people: [
        { email: viewer, role: "viewer" },
        { email: commenter, role: "commenter" },
      ],
    });
    const agent = devAgent(owner, ["publish", "read"]);
    const html = await publishHtml(hub, session(owner));
    const before = fake.requests.length;
    expect((await editSession(hub, item.id, session(viewer))).status).toBe(403);
    expect((await editSession(hub, item.id, session(commenter))).status).toBe(403);
    expect((await editSession(hub, item.id, session(email("stranger")))).status).toBe(404);
    expect((await editSession(hub, item.id, agent)).status).toBe(403);
    expect((await editSession(hub, html.item.id, session(owner))).status).toBe(400);
    expect(fake.requests.length).toBe(before);
  });

  it("answers 503 viewer_not_configured without DWS", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const { item } = await publishPdf(hub, owner);
    const res = await editSession(hub, item.id, session(owner));
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("viewer_not_configured");
  });

  it("answers 409 working_copy_limit when DWS_MAX_WORKING_COPIES items already have markup in progress", async () => {
    const { hub } = hubWith(fake, { DWS_MAX_WORKING_COPIES: "1" });
    const owner = email("owner");
    const one = await publishPdf(hub, owner, "one");
    const two = await publishPdf(hub, owner, "two");
    expect((await editSession(hub, one.item.id, session(owner))).status).toBe(200);
    const res = await editSession(hub, two.item.id, session(owner));
    expect(res.status).toBe(409);
    // It names the item holding the markup: the owner can open it (markup presence).
    expect(await res.json()).toMatchObject({
      error: { code: "working_copy_limit", items: [{ id: one.item.id, title: "one" }], other_items: 0 },
    });
    // Someone who cannot open "one" is told only that one other item holds markup.
    const other = email("other");
    const theirs = await publishPdf(hub, other, "theirs");
    const refused = await editSession(hub, theirs.item.id, session(other));
    const body = (await refused.json()) as { error: { items: unknown[]; other_items: number } };
    expect(body.error).toMatchObject({ items: [], other_items: 1 });
    expect(JSON.stringify(body)).not.toContain(one.item.id);
  });

  it("GET /working-copy with save_id says whether that save recorded, and a renewal for a copy that ended is 409 working_copy_gone (fix-editor-state)", async () => {
    const { hub } = hubWith(fake);
    const owner = email("owner");
    const { item } = await publishPdf(hub, owner, "Save asked about");
    const g = (await (await editSession(hub, item.id, session(owner))).json()) as EditGrant & {
      session_ref: string;
    };
    const saveId = "5d0b3e2a-1c4f-4a7e-9b12-334455667788";
    const ask = (id: string) =>
      hub.app.request(
        `/api/items/${item.id}/working-copy?working_copy_id=${g.working_copy.id}&save_id=${id}`,
        {
          headers: session(owner),
        },
      );
    expect(await (await ask(saveId)).json()).toMatchObject({
      asked: { live: true, save: { save_id: saveId, recorded: null } },
    });
    const saved = await save(hub, item.id, session(owner), {
      working_copy_id: g.working_copy.id,
      save_id: saveId,
    });
    expect(saved.status).toBe(201);
    expect(await (await ask(saveId)).json()).toMatchObject({
      asked: { live: true, save: { save_id: saveId, recorded: { number: 2 } } },
    });
    expect((await ask("bad id!")).status).toBe(400);
    const discard = await hub.app.request(`/api/items/${item.id}/working-copy/${g.working_copy.id}`, {
      method: "DELETE",
      headers: session(owner),
    });
    expect(discard.status).toBe(200);
    const uploads = fake.uploads;
    const renewals = [
      // The renewal route of the copy, which the web app uses ...
      await hub.app.request(
        `/api/items/${item.id}/working-copy/${g.working_copy.id}/renewal`,
        json("POST", { session_ref: g.session_ref }, session(owner)),
      ),
      // ... and the edit-session route with the copy named.
      await hub.app.request(
        `/api/items/${item.id}/edit-session`,
        json(
          "POST",
          { renewal: true, session_ref: g.session_ref, working_copy_id: g.working_copy.id },
          session(owner),
        ),
      ),
    ];
    for (const renewal of renewals) {
      expect(renewal.status).toBe(409);
      expect(await renewal.json()).toMatchObject({ error: { code: "working_copy_gone" } });
    }
    expect(fake.uploads, "no new copy for a renewal of an ended one").toBe(uploads);
    // On a live copy the renewal route renews it; an agent token is refused.
    const live = (await (await editSession(hub, item.id, session(owner))).json()) as EditGrant & {
      session_ref: string;
    };
    const renewed = await hub.app.request(
      `/api/items/${item.id}/working-copy/${live.working_copy.id}/renewal`,
      json("POST", { session_ref: live.session_ref }, session(owner)),
    );
    expect(renewed.status).toBe(200);
    expect(await renewed.json()).toMatchObject({ renewal: true, working_copy: { id: live.working_copy.id } });
    const agent = await hub.app.request(
      `/api/cli/items/${item.id}/working-copy/${live.working_copy.id}/renewal`,
      json("POST", { session_ref: live.session_ref }, devAgent(owner, ["publish", "read"])),
    );
    expect(agent.status).toBe(403);
    // A request tied to a save reserved for someone else is refused before anything is done.
    const other = await save(hub, item.id, session(owner), {
      working_copy_id: live.working_copy.id,
      save_id: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
      as_user: "usr_someone_else",
    });
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({ error: { code: "account_changed" } });
    const otherAsk = await hub.app.request(
      `/api/items/${item.id}/working-copy?working_copy_id=${live.working_copy.id}&save_id=${saveId}&as_user=usr_someone_else`,
      { headers: session(owner) },
    );
    expect(otherAsk.status).toBe(409);
    // This file's fake DWS keeps at most 10 documents: give this one back.
    const done = await hub.app.request(`/api/items/${item.id}/working-copy/${live.working_copy.id}`, {
      method: "DELETE",
      headers: session(owner),
    });
    expect(done.status).toBe(200);
  });

  it("GET /working-copy answers editors and owners with the live copy and what ended the one they name; refuses viewers (403) and agent tokens (403)", async () => {
    const { hub } = hubWith(fake);
    const owner = email("owner");
    const viewer = email("viewer");
    const { item } = await publishPdf(hub, owner, "Status");
    await share(hub, owner, item.id, { people: [{ email: viewer, role: "viewer" }] });
    const status = (headers: Record<string, string>, wc?: string) => {
      const prefix = "X-Dev-Agent" in headers ? "/api/cli" : "/api";
      return hub.app.request(`${prefix}/items/${item.id}/working-copy${wc ? `?working_copy_id=${wc}` : ""}`, {
        headers,
      });
    };
    const none = await status(session(owner));
    expect(none.status).toBe(200);
    expect(await none.json()).toMatchObject({ working_copy: null, started_by: null, asked: null });
    const g = (await (await editSession(hub, item.id, session(owner))).json()) as EditGrant;
    const requestsBefore = fake.requests.length;
    const live = await status(session(owner), g.working_copy.id);
    expect(live.headers.get("cache-control")).toBe("no-store");
    expect(await live.json()).toMatchObject({
      working_copy: { id: g.working_copy.id, base_version_number: 1 },
      started_by: { email: owner },
      asked: { id: g.working_copy.id, live: true, end_reason: null },
    });
    expect(fake.requests.length, "no DWS call of any kind").toBe(requestsBefore);
    const refused = await status(session(viewer));
    expect(refused.status).toBe(403);
    // The route's own refusals say so, the same for no access and no item (a missing route does not).
    expect(await refused.json()).toMatchObject({ error: { answered_by: "working-copy-status" } });
    const missing = await hub.app.request("/api/items/itm_nope/working-copy", { headers: session(owner) });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({
      error: { code: "not_found", answered_by: "working-copy-status" },
    });
    expect((await status(devAgent(owner, ["publish", "read"]))).status).toBe(403);
    const discard = await hub.app.request(`/api/items/${item.id}/working-copy/${g.working_copy.id}`, {
      method: "DELETE",
      headers: session(owner),
    });
    expect(discard.status).toBe(200);
    expect(await (await status(session(owner), g.working_copy.id)).json()).toMatchObject({
      working_copy: null,
      asked: { live: false, end_reason: "discarded" },
    });
    expect((await status(session(owner), "bad id!")).status).toBe(400);
  });
});

describe("saving and discarding", () => {
  it("saves the working copy as version 2; after another version is published, a save is 409 stale and names it, and over_version_id saves on top", async () => {
    const { hub } = hubWith(fake);
    const owner = email("owner");
    const { item } = await publishPdf(hub, owner);
    const g = (await (await editSession(hub, item.id, session(owner))).json()) as EditGrant;
    const doc = lastDocument();
    fake.annotate(doc, { name: "mark" });

    const s1 = await save(hub, item.id, session(owner), { working_copy_id: g.working_copy.id });
    expect(s1.status).toBe(201);
    const b1 = (await s1.json()) as {
      version: { id: string; number: number };
      working_copy: EditGrant["working_copy"];
    };
    expect(b1.version.number).toBe(2);
    expect(b1.working_copy).toMatchObject({ base_version_id: b1.version.id, saves: 1, stale: false });

    const publish = await hub.app.request(
      `/api/items/${item.id}/versions`,
      multipart({ file: new Blob([PDF_BYTES]) }, session(owner)),
    );
    expect(publish.status).toBe(201);
    const v3 = ((await publish.json()) as { version: { id: string; number: number } }).version;
    const stale = await save(hub, item.id, session(owner), { working_copy_id: g.working_copy.id });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      error: { code: "working_copy_stale", current_version: { id: v3.id, number: 3 } },
    });
    const over = await save(hub, item.id, session(owner), {
      working_copy_id: g.working_copy.id,
      over_version_id: v3.id,
    });
    expect(over.status).toBe(201);
    const overBody = (await over.json()) as { version: { number: number; message: string } };
    expect(overBody.version.number).toBe(4);
    // What the save over version 3 left out is in the version (review of #25).
    expect(overBody.version.message).toBe(
      "Saved from PDF markup over version 3; version 3's changes are not in it",
    );
    const created = (await audit(hub, owner, item.id)).find(
      (e) => e.action === "version.create" && e.detail.number === 4,
    );
    expect(created?.detail).toMatchObject({
      source: "working_copy",
      savedOverVersionId: v3.id,
      savedOverVersionNumber: 3,
    });
  });

  it("a save asked again with the same save_id answers 200 with the version it recorded, and saves nothing (review of #25)", async () => {
    const { hub } = hubWith(fake);
    const owner = email("owner");
    const { item } = await publishPdf(hub, owner, "Same save id");
    const g = (await (await editSession(hub, item.id, session(owner))).json()) as EditGrant;
    const body = { working_copy_id: g.working_copy.id, save_id: "7f0c2a52-5b1e-4c1e-9d8e-2f6a0b3c4d5e" };
    const first = await save(hub, item.id, session(owner), body);
    expect(first.status).toBe(201);
    const b1 = (await first.json()) as { version: { id: string }; already_saved: boolean };
    expect(b1.already_saved).toBe(false);
    const again = await save(hub, item.id, session(owner), body);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({
      already_saved: true,
      version: { id: b1.version.id, number: 2 },
    });
    const versions = await hub.app.request(`/api/items/${item.id}/versions`, { headers: session(owner) });
    expect(((await versions.json()) as { versions: unknown[] }).versions).toHaveLength(2);
    const bad = await save(hub, item.id, session(owner), { ...body, save_id: "x" });
    expect(bad.status).toBe(400);
    // The web app's route: the same, and save_id is required (a hub from before save ids has no
    // such route and answers 404, so a browser never repeats a save to it).
    const saves = (b: unknown) =>
      hub.app.request(`/api/items/${item.id}/working-copy/saves`, json("POST", b, session(owner)));
    const repeat = await saves(body);
    expect(repeat.status).toBe(200);
    expect(await repeat.json()).toMatchObject({ already_saved: true, version: { id: b1.version.id } });
    const missing = await saves({ working_copy_id: g.working_copy.id });
    expect(missing.status).toBe(400);
    const fresh = await saves({
      working_copy_id: g.working_copy.id,
      save_id: "0c5d1d3e-9a7b-4f60-8a11-1f2e3d4c5b6a",
    });
    expect(fresh.status).toBe(201);
  });

  it("a repeat that reaches a hub without the PDF viewer is still told the version its save recorded; a new save there is 503 (review of the integrated branch)", async () => {
    const { hub } = hubWith(fake);
    const owner = email("owner");
    const { item } = await publishPdf(hub, owner, "Repeat without markup");
    const g = (await (await editSession(hub, item.id, session(owner))).json()) as EditGrant;
    const saves = (h: Hub, b: unknown, headers = session(owner)) => {
      const prefix = "X-Dev-Agent" in headers ? "/api/cli" : "/api";
      return h.app.request(`${prefix}/items/${item.id}/working-copy/saves`, json("POST", b, headers));
    };
    const body = { working_copy_id: g.working_copy.id, save_id: "3b0e6c0e-8f1a-4d2b-9c3d-5e6f7a8b9c0d" };
    const first = await saves(hub, body);
    expect(first.status).toBe(201);
    const b1 = (await first.json()) as { version: { id: string } };
    // The answer was lost; the repeat reaches a hub where PDF markup is not configured.
    const bare = makeHub(t.db, { ORG_NAME: hub.config.orgName });
    const repeat = await saves(bare, body);
    expect(repeat.status, "told what its save did, not a refusal").toBe(200);
    expect(await repeat.json()).toMatchObject({
      already_saved: true,
      version: { id: b1.version.id, number: 2 },
      working_copy: { id: g.working_copy.id, base_version_id: b1.version.id },
    });
    // A save id that recorded nothing, or none at all, is refused as before.
    const fresh = await saves(bare, { ...body, save_id: "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a" });
    expect(fresh.status).toBe(503);
    expect(((await fresh.json()) as { error: { code: string } }).error.code).toBe("viewer_not_configured");
    expect(
      (
        await bare.app.request(
          `/api/items/${item.id}/working-copy/save`,
          json("POST", { working_copy_id: g.working_copy.id }, session(owner)),
        )
      ).status,
    ).toBe(503);
    // Someone without access learns nothing from it; an agent token is refused before anything is read.
    expect((await saves(bare, body, session(email("stranger")))).status).toBe(404);
    expect((await saves(bare, body, devAgent(owner, ["read", "publish"]))).status).toBe(403);
  });

  it("GET /working-copy on a hub without the PDF viewer still says whether a save recorded and whether its copy is live, and reports no working copy; agent tokens 403 (fix2-editor-ui, E4)", async () => {
    const { hub } = hubWith(fake);
    const owner = email("owner");
    const { item } = await publishPdf(hub, owner, "Save asked about without markup");
    const g = (await (await editSession(hub, item.id, session(owner))).json()) as EditGrant;
    const saveId = "6e1c4f3b-2d5a-4b8f-8c23-445566778899";
    const saved = await save(hub, item.id, session(owner), {
      working_copy_id: g.working_copy.id,
      save_id: saveId,
    });
    expect(saved.status).toBe(201);
    // The answer was lost; the page reloads against a hub where PDF markup is not configured.
    const bare = makeHub(t.db, { ORG_NAME: hub.config.orgName });
    const ask = (id: string, headers = session(owner)) => {
      const prefix = "X-Dev-Agent" in headers ? "/api/cli" : "/api";
      return bare.app.request(
        `${prefix}/items/${item.id}/working-copy?working_copy_id=${g.working_copy.id}&save_id=${id}`,
        {
          headers,
        },
      );
    };
    const answer = await ask(saveId);
    expect(answer.status, "a database read, answered without a provider").toBe(200);
    expect(await answer.json()).toEqual({
      working_copy: null,
      started_by: null,
      last_opened_at: null,
      asked: {
        id: g.working_copy.id,
        live: true,
        end_reason: null,
        save: { save_id: saveId, recorded: { version_id: expect.any(String), number: 2 } },
      },
    });
    // A save id that recorded nothing: not recorded, and the copy still live (so not settled).
    expect(await (await ask("0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d")).json()).toMatchObject({
      asked: { live: true, save: { recorded: null } },
    });
    // An open editor's poll (no save_id) is not answered there: it keeps its 503 and asks again,
    // so a page loaded on a hub with the viewer is never told its live copy is gone.
    const poll = await bare.app.request(
      `/api/items/${item.id}/working-copy?working_copy_id=${g.working_copy.id}`,
      {
        headers: session(owner),
      },
    );
    expect(poll.status).toBe(503);
    expect(((await poll.json()) as { error: { code: string } }).error.code).toBe("viewer_not_configured");
    // Without save_id the 503 comes first, before the request's other checks: a
    // malformed working_copy_id, or an as_user that is not the caller, still answers 503.
    for (const query of ["working_copy_id=not%20an%20id", `as_user=${encodeURIComponent("someone-else")}`]) {
      const early = await bare.app.request(`/api/items/${item.id}/working-copy?${query}`, {
        headers: session(owner),
      });
      expect(
        [early.status, ((await early.json()) as { error: { code: string } }).error.code],
        `without save_id, ${query}`,
      ).toEqual([503, "viewer_not_configured"]);
    }
    // Viewers and strangers as before; an agent token is refused before anything is read.
    expect((await ask(saveId, session(email("stranger")))).status).toBe(404);
    expect((await ask(saveId, devAgent(owner, ["read", "publish"]))).status).toBe(403);
  });

  it("a client that goes away during the save stops it: nothing is recorded, the lease is given back, and the next save works (review of #25)", async () => {
    const { hub } = hubWith(fake);
    const owner = email("owner");
    const { item } = await publishPdf(hub, owner, "Request closed");
    const g = (await (await editSession(hub, item.id, session(owner))).json()) as EditGrant;
    fake.annotate(lastDocument(), { name: "mark" });
    const controller = new AbortController();
    fake.onExport = () => controller.abort(); // the browser goes away during the first export
    try {
      const res = await hub.app.request(`/api/items/${item.id}/working-copy/save`, {
        ...json("POST", { working_copy_id: g.working_copy.id }, session(owner)),
        signal: controller.signal,
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: { code: "working_copy_save_stopped" } });
    } finally {
      fake.onExport = null;
    }
    const versions = await hub.app.request(`/api/items/${item.id}/versions`, { headers: session(owner) });
    expect(((await versions.json()) as { versions: unknown[] }).versions).toHaveLength(1);
    const [row] = await t.handle.sql<{ lease_id: string | null }[]>`
      SELECT lease_id FROM pdf_working_copies WHERE id = ${g.working_copy.id}`;
    expect(row?.lease_id, "the save lease was given back").toBeNull();
    const again = await save(hub, item.id, session(owner), { working_copy_id: g.working_copy.id });
    expect(again.status).toBe(201);
    expect(((await again.json()) as { version: { number: number } }).version.number).toBe(2);
  });

  it("discard ends the copy and deletes it at DWS; a save of it afterwards is 409 working_copy_gone; agents cannot do either", async () => {
    const { hub } = hubWith(fake);
    const owner = email("owner");
    const { item } = await publishPdf(hub, owner);
    const g = (await (await editSession(hub, item.id, session(owner))).json()) as EditGrant;
    const agent = devAgent(owner, ["publish", "read"]);
    expect((await save(hub, item.id, agent, { working_copy_id: g.working_copy.id })).status).toBe(403);
    expect(
      (
        await hub.app.request(`/api/cli/items/${item.id}/working-copy/${g.working_copy.id}`, {
          method: "DELETE",
          headers: agent,
        })
      ).status,
    ).toBe(403);

    const deletes = fake.deletes;
    const d = await hub.app.request(`/api/items/${item.id}/working-copy/${g.working_copy.id}`, {
      method: "DELETE",
      headers: session(owner),
    });
    expect(d.status).toBe(200);
    expect(fake.deletes).toBe(deletes + 1);
    const res = await save(hub, item.id, session(owner), { working_copy_id: g.working_copy.id });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("working_copy_gone");
    expect((await save(hub, item.id, session(owner), {})).status).toBe(400);
  });
});

describe("removing an editor (C71)", () => {
  it("re-keys the working copy right after the sharing change: a new document, the old one deleted, the editor refused", async () => {
    const { hub } = hubWith(fake);
    const owner = email("owner");
    const editor = email("editor");
    const { item } = await publishPdf(hub, owner);
    await share(hub, owner, item.id, { people: [{ email: editor, role: "editor" }] });
    await editSession(hub, item.id, session(editor));
    const doc = lastDocument();
    fake.annotate(doc, { name: "unsaved" });
    const uploads = fake.uploads;

    await share(hub, owner, item.id, { remove_people: [editor] });
    expect(fake.documents.has(doc)).toBe(false);
    expect(fake.uploads).toBe(uploads + 1);
    expect((await editSession(hub, item.id, session(editor))).status).toBe(404);
    const back = await editSession(hub, item.id, session(owner));
    const newDoc = lastDocument();
    expect(back.status).toBe(200);
    expect(newDoc).not.toBe(doc);
    expect(fake.doc(newDoc).annotations.map((a) => a.name)).toEqual(["unsaved"]);
  });
});

describe("GET /api/items/:id/compare (C72)", () => {
  it("lists the marks a save added, for a viewer too; 404 without access; 400 without both versions", async () => {
    const { hub } = hubWith(fake);
    const owner = email("owner");
    const viewer = email("viewer");
    const { item } = await publishPdf(hub, owner);
    await share(hub, owner, item.id, { people: [{ email: viewer, role: "viewer" }] });
    const g = (await (await editSession(hub, item.id, session(owner))).json()) as EditGrant;
    fake.annotate(lastDocument(), { name: "first", type: "pspdfkit/ink", creatorName: "Owner" });
    const v2 = (
      (await (await save(hub, item.id, session(owner), { working_copy_id: g.working_copy.id })).json()) as {
        version: { id: string };
      }
    ).version;
    fake.annotate(lastDocument(), {
      name: "second",
      type: "pspdfkit/text",
      pageIndex: 1,
      text: { format: "plain", value: "hello" },
    });
    const v3 = (
      (await (await save(hub, item.id, session(owner), { working_copy_id: g.working_copy.id })).json()) as {
        version: { id: string };
      }
    ).version;

    const res = await hub.app.request(`/api/items/${item.id}/compare?from=${v2.id}&to=${v3.id}`, {
      headers: session(viewer),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      comparable: true,
      from: { number: 2, source: "saved" },
      to: { number: 3, source: "saved" },
      added: [{ name: "second", type: "pspdfkit/text", page_index: 1, text: "hello" }],
      removed: [],
      unchanged: 1,
      matched_by_content: 0,
    });
    expect(
      (
        await hub.app.request(`/api/items/${item.id}/compare?from=${v2.id}&to=${v3.id}`, {
          headers: session(email("stranger")),
        })
      ).status,
    ).toBe(404);
    expect(
      (await hub.app.request(`/api/items/${item.id}/compare?from=${v2.id}`, { headers: session(owner) }))
        .status,
    ).toBe(400);
  });

  it("answers 429 with Retry-After past the per-caller bound, for that caller only, until the window ends", async () => {
    let now = 1_000_000;
    const { hub } = hubWith(
      fake,
      {},
      { compareRate: new PerCallerRate(COMPARES_PER_WINDOW, COMPARE_WINDOW_MS, () => now) },
    );
    const owner = email("cmprate");
    const other = email("cmprate2");
    const { item } = await publishPdf(hub, owner, "Rate");
    await share(hub, owner, item.id, { people: [{ email: other, role: "viewer" }] });
    const v = item.current_version_id;
    const compare = (who: string) =>
      hub.app.request(`/api/items/${item.id}/compare?from=${v}&to=${v}`, { headers: session(who) });
    for (let i = 0; i < COMPARES_PER_WINDOW; i++) expect((await compare(owner)).status).toBe(200);
    const refused = await compare(owner);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Retry-After")).toBe(String(COMPARE_WINDOW_MS / 1000));
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("too_many_compares");
    expect((await compare(other)).status).toBe(200);
    now += COMPARE_WINDOW_MS;
    expect((await compare(owner)).status).toBe(200);
  });

  it("answers HEAD with 405: no provider read, no allowance spent, no audit row (wave-1 review)", async () => {
    const { hub } = hubWith(
      fake,
      {},
      { compareRate: new PerCallerRate(1, COMPARE_WINDOW_MS, () => 1_000_000) },
    );
    const owner = email("cmphead");
    const { item } = await publishPdf(hub, owner, "Head");
    const v = item.current_version_id;
    const url = `/api/items/${item.id}/compare?from=${v}&to=${v}`;
    // A cached copy and no recorded state: a comparison would read DWS.
    const viewed = await hub.app.request(`/api/items/${item.id}/versions/current/viewer-session`, {
      method: "POST",
      headers: session(owner),
    });
    expect(viewed.status).toBe(200);
    const reads = fake.requests.filter((r) => r.operation === "instant_json").length;
    const head = await hub.app.request(url, { method: "HEAD", headers: session(owner) });
    expect(head.status).toBe(405);
    expect(fake.requests.filter((r) => r.operation === "instant_json").length).toBe(reads);
    expect((await audit(hub, owner, item.id)).filter((e) => e.action === "version.compare")).toEqual([]);
    // The one comparison this caller may make in the window is still there, and it reads DWS.
    expect((await hub.app.request(url, { headers: session(owner) })).status).toBe(200);
    expect(fake.requests.filter((r) => r.operation === "instant_json").length).toBeGreaterThan(reads);
  });
});
