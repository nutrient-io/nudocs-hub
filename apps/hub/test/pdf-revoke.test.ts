// Narrowing sharing through the HTTP routes revokes the item's DWS copies before the route
// answers (findings 3 and 6, "Revoke on removal"): a person's grant removed (DELETE
// /api/items/:id/grants, or remove_people on POST /api/items/:id/share) or the organisation
// link turned off (PUT /api/items/:id/link). Against the fake DWS; the responses keep their shape.

import { DwsViewerClient } from "@artifact-hub/core";
import { type FakeDws, startFakeDws } from "@artifact-hub/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { email, type Hub, json, makeHub, multipart, PDF_BYTES, session, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

let fake: FakeDws;
let hub: Hub;
beforeAll(async () => {
  fake = await startFakeDws();
  const client = new DwsViewerClient({ apiKey: fake.apiKey, baseUrl: fake.url, timeoutMs: 5_000 });
  const quiet = { log: () => {}, warn: () => {}, error: () => {} };
  hub = makeHub(t.db, { DWS_API_KEY: fake.apiKey }, { dws: client, log: quiet });
});
afterAll(async () => {
  await fake.stop();
});

async function publishPdf(owner: string, title: string) {
  const res = await hub.app.request(
    "/api/items",
    multipart({ kind: "pdf", title, file: new Blob([PDF_BYTES]) }, session(owner)),
  );
  expect(res.status).toBe(201);
  return ((await res.json()) as { item: { id: string } }).item.id;
}

async function shareChange(owner: string, itemId: string, change: unknown) {
  const res = await hub.app.request(`/api/items/${itemId}/share`, json("POST", change, session(owner)));
  expect(res.status).toBe(200);
  return res.json();
}

/** Opens the item as `who` and returns the DWS document the session was issued for. */
async function openCopy(itemId: string, who: string): Promise<string> {
  const res = await hub.app.request(`/api/items/${itemId}/versions/current/viewer-session`, {
    method: "POST",
    headers: session(who),
  });
  expect(res.status, who).toBe(200);
  const json = fake.sessions.at(-1)?.json as { allowed_documents: { document_id: string }[] };
  return json.allowed_documents[0]?.document_id as string;
}

const reasons = async (itemId: string) =>
  (
    await t.handle.sql<{ state: string; delete_reason: string | null }[]>`
      SELECT state, delete_reason FROM viewer_documents WHERE item_id = ${itemId} ORDER BY created_at, id`
  ).map((r) => [r.state, r.delete_reason]);

describe("narrowing sharing over HTTP", () => {
  it("DELETE /grants deletes the copy before answering; the removed person is refused, a remaining one gets a new copy", async () => {
    const owner = email("owner");
    const bob = email("bob");
    const carol = email("carol");
    const id = await publishPdf(owner, "grants");
    await shareChange(owner, id, {
      people: [
        { email: bob, role: "viewer" },
        { email: carol, role: "viewer" },
      ],
    });
    const copy = await openCopy(id, bob);
    expect(fake.documents.has(copy)).toBe(true);

    const res = await hub.app.request(
      `/api/items/${id}/grants`,
      json("DELETE", { principal: { type: "user", email: bob } }, session(owner)),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ removed: true });
    expect(fake.documents.has(copy)).toBe(false);
    expect(await reasons(id)).toEqual([["deleted", "access_revoked"]]);

    const refused = await hub.app.request(`/api/items/${id}/versions/current/viewer-session`, {
      method: "POST",
      headers: session(bob),
    });
    expect(refused.status).toBe(404);
    const uploads = fake.uploads;
    const fresh = await openCopy(id, carol);
    expect(fresh).not.toBe(copy);
    expect(fake.uploads).toBe(uploads + 1);
  });

  it("POST /share with remove_people, and PUT /link restricted, delete the copy before answering", async () => {
    const owner = email("owner");
    const bob = email("bob");
    const viaShare = await publishPdf(owner, "share");
    await shareChange(owner, viaShare, { people: [{ email: bob, role: "viewer" }] });
    const shareCopy = await openCopy(viaShare, bob);
    const changed = (await shareChange(owner, viaShare, { remove_people: [bob] })) as {
      changes: unknown;
    };
    expect(changed.changes).toMatchObject({ removed: [{ email: bob, removed: true }] });
    expect(fake.documents.has(shareCopy)).toBe(false);
    expect(await reasons(viaShare)).toEqual([["deleted", "access_revoked"]]);

    const viaLink = await publishPdf(owner, "link");
    const on = await hub.app.request(
      `/api/items/${viaLink}/link`,
      json("PUT", { mode: "organisation", role: "viewer" }, session(owner)),
    );
    expect(on.status).toBe(200);
    const linkCopy = await openCopy(viaLink, bob);
    const off = await hub.app.request(
      `/api/items/${viaLink}/link`,
      json("PUT", { mode: "restricted" }, session(owner)),
    );
    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({ link: { mode: "restricted", role: null } });
    expect(fake.documents.has(linkCopy)).toBe(false);
    expect(await reasons(viaLink)).toEqual([["deleted", "access_revoked"]]);
  });
});
