// XLSX and DOCX in the document viewer: the same DWS Viewer path as PDF (dws-viewer.ts), read
// only. The hub uploads the original bytes with their Office media type as the cached copy; DWS
// converts it. Against the fake DWS (CI never calls DWS): what DWS receives, the session
// shape, /api/config, data classes, the shared cap, refusals worded for the kind, markup
// refused, revocation on a sharing change, deletion with the item, and the download unchanged.

import { DwsViewerClient } from "@artifact-hub/core";
import { type FakeDws, startFakeDws } from "@artifact-hub/core/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { STORED_MEDIA_TYPE } from "../src/validate.js";
import {
  DOCX_BYTES,
  email,
  type Hub,
  json,
  makeHub,
  makeZip,
  multipart,
  PDF_BYTES,
  session,
  useTestDatabase,
  XLSX_BYTES,
} from "./helpers.js";

const t = useTestDatabase();

let fake: FakeDws;
beforeAll(async () => {
  fake = await startFakeDws();
});
afterAll(async () => {
  await fake.stop();
});
// As in pdf-viewer.test.ts: no copies on record at the start of a test, so the cap is the test's own.
beforeEach(async () => {
  await t.handle.sql`
    UPDATE viewer_documents
    SET state = 'deleted', deleted_at = now(), lease_id = NULL, lease_until = NULL,
        delete_requested_at = COALESCE(delete_requested_at, now()),
        delete_reason = COALESCE(delete_reason, 'test_reset')
    WHERE deleted_at IS NULL`;
  await t.handle.sql`DELETE FROM viewer_unknown_documents`;
});

type OfficeKind = "xlsx" | "docx";
const OFFICE: { kind: OfficeKind; bytes: Uint8Array; label: string }[] = [
  { kind: "xlsx", bytes: XLSX_BYTES, label: "Excel" },
  { kind: "docx", bytes: DOCX_BYTES, label: "Word" },
];

function hubWith(f: FakeDws, env: Record<string, string> = {}) {
  const lines: string[] = [];
  const push = (l: string) => lines.push(String(l));
  const client = new DwsViewerClient({ apiKey: f.apiKey, baseUrl: f.url, timeoutMs: 5_000 });
  const hub = makeHub(
    t.db,
    { DWS_API_KEY: f.apiKey, ...env },
    { dws: client, log: { log: push, warn: push, error: push } },
  );
  return { hub, client, lines };
}

async function publish(
  hub: Hub,
  who: string,
  kind: string,
  bytes: Uint8Array,
  extra: Record<string, string> = {},
) {
  const res = await hub.app.request(
    "/api/items",
    multipart({ kind, title: `A ${kind} file`, ...extra, file: new Blob([bytes]) }, session(who)),
  );
  if (res.status !== 201) throw new Error(`publish failed: ${res.status} ${await res.text()}`);
  return ((await res.json()) as { item: { id: string; current_version_id: string } }).item;
}

const openSession = (hub: Hub, itemId: string, headers: Record<string, string>, body?: unknown) =>
  hub.app.request(`/api/items/${itemId}/versions/current/viewer-session`, {
    method: "POST",
    headers: { ...headers, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

const errorOf = async (res: Response) =>
  ((await res.json()) as { error: { code: string; message: string } }).error;

async function opens(hub: Hub, owner: string, itemId: string) {
  const res = await hub.app.request(`/api/items/${itemId}/audit`, { headers: session(owner) });
  return (
    (await res.json()) as {
      events: { action: string; outcome: string; reason: string | null; detail: Record<string, unknown> }[];
    }
  ).events.filter((e) => e.action === "item.open");
}

describe("XLSX and DOCX in the document viewer", () => {
  for (const { kind, bytes } of OFFICE) {
    it(`${kind}: every role gets a read-only session; DWS gets the original bytes with the Office media type, once`, async () => {
      const { hub } = hubWith(fake);
      const owner = email(`${kind}-owner`);
      const people = { viewer: email("v"), commenter: email("c"), editor: email("e") };
      const item = await publish(hub, owner, kind, bytes);
      const share = await hub.app.request(
        `/api/items/${item.id}/share`,
        json(
          "POST",
          { people: Object.entries(people).map(([role, e]) => ({ email: e, role })) },
          session(owner),
        ),
      );
      expect(share.status).toBe(200);
      const sessionsBefore = fake.sessions.length;
      const uploadsBefore = fake.uploads;
      for (const who of [owner, people.viewer, people.commenter, people.editor]) {
        // A client asking for more is ignored, as for PDF.
        const res = await openSession(hub, item.id, session(who), {
          purpose: "edit",
          permissions: ["write"],
        });
        expect(res.status, who).toBe(200);
        const body = (await res.json()) as { kind: string; version_id: string; session: { token: string } };
        expect(body.kind).toBe(kind);
        expect(body.version_id).toBe(item.current_version_id);
        expect(Object.keys(body.session)).toEqual(["token"]);
      }
      expect(fake.uploads - uploadsBefore, "one upload for four opens").toBe(1);
      const upload = fake.requests.filter((r) => r.operation === "upload").at(-1);
      expect(upload).toMatchObject({
        bytes: bytes.byteLength,
        contentType: STORED_MEDIA_TYPE[kind],
        keyOk: true,
      });
      const sent0 = fake.sessions.slice(sessionsBefore) as {
        json: { allowed_documents: { document_id: string }[] };
      }[];
      const ids = new Set(sent0.flatMap((s) => s.json.allowed_documents.map((d) => d.document_id)));
      expect(ids.size, "every session is for one document").toBe(1);
      const [docId] = [...ids];
      // The sessions are for the copy holding this version's original bytes.
      expect(
        fake.doc(docId as string).content.equals(Buffer.from(bytes)),
        "DWS holds the original bytes",
      ).toBe(true);
      const sent = fake.sessions
        .slice(sessionsBefore)
        .map((s) => s.json as { allowed_documents: { permissions: string[] }[] });
      expect(sent).toHaveLength(4);
      for (const s of sent) expect(s.allowed_documents.map((d) => d.permissions)).toEqual([["read"]]);
      const events = await opens(hub, owner, item.id);
      expect(events).toHaveLength(4);
      for (const e of events) {
        expect(e).toMatchObject({
          outcome: "allowed",
          detail: { provider: "dws", kind, purpose: "view", permissions: ["read"] },
        });
      }

      // The download is still the original, byte for byte: nothing the hub stores changed.
      const dl = await hub.app.request(
        `/api/items/${item.id}/versions/${item.current_version_id}/content?download=1`,
        {
          headers: session(people.viewer),
        },
      );
      expect(dl.status).toBe(200);
      expect(Buffer.from(await dl.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true);
    });
  }

  it("the upload's media type follows the item's kind, not the shared blob row's first writer", async () => {
    const own = await startFakeDws();
    try {
      const { hub } = hubWith(own);
      const owner = email("both");
      // One archive with both main parts: the validator accepts it as either kind.
      const xml = (x: string) => new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>${x}`);
      const both = makeZip([
        { name: "[Content_Types].xml", data: xml("<Types/>") },
        { name: "_rels/.rels", data: xml("<Relationships/>") },
        { name: "word/document.xml", data: xml("<w:document/>") },
        { name: "xl/workbook.xml", data: xml("<workbook/>") },
      ]);
      await publish(hub, owner, "docx", both);
      const sheet = await publish(hub, owner, "xlsx", both);
      expect((await openSession(hub, sheet.id, session(owner))).status).toBe(200);
      expect(own.requests.filter((r) => r.operation === "upload").map((r) => r.contentType)).toEqual([
        STORED_MEDIA_TYPE.xlsx,
      ]);
    } finally {
      await own.stop();
    }
  });

  it("markup stays PDF-only: an edit session on an xlsx or docx item is refused and nothing reaches DWS", async () => {
    const { hub } = hubWith(fake);
    const owner = email("markup");
    for (const { kind, bytes } of OFFICE) {
      const item = await publish(hub, owner, kind, bytes);
      const before = fake.requests.length;
      const res = await hub.app.request(`/api/items/${item.id}/edit-session`, {
        method: "POST",
        headers: session(owner),
      });
      expect(res.status, kind).toBe(400);
      expect(await errorOf(res)).toEqual({ code: "invalid", message: "only pdf items can be marked up" });
      expect(fake.requests.length, kind).toBe(before);
    }
  });

  it("/api/config: xlsx and docx fall back to DWS when DocAuth is unconfigured, and docx takes DocAuth precedence when wired", async () => {
    const { hub } = hubWith(fake);
    const cfg = (await (await hub.app.request("/api/config", { headers: session(email("x")) })).json()) as {
      viewers: Record<string, unknown>;
    };
    expect(cfg.viewers).toMatchObject({
      pdf: { status: "ready" },
      xlsx: { status: "ready" },
      docx: { status: "ready", provider: "dws" },
    });

    const keyless = makeHub(t.db);
    const cfg2 = (await (
      await keyless.app.request("/api/config", { headers: session(email("y")) })
    ).json()) as {
      viewers: Record<string, unknown>;
    };
    for (const kind of ["pdf", "docx", "xlsx"]) {
      expect(cfg2.viewers[kind], kind).toEqual({ status: "not_configured", missing: ["DWS_API_KEY"] });
    }

    const office = await publish(keyless, email("k"), "xlsx", XLSX_BYTES);
    const none = await openSession(keyless, office.id, session(email("k")));
    expect(none.status).toBe(503);
    expect((await errorOf(none)).code).toBe("viewer_not_configured");
  });

  it("Office files have their own data-class list: a confidential xlsx is refused by default with nothing at DWS, and opens once confidential is named; a confidential PDF opens either way", async () => {
    for (const [env, officeOpens] of [
      [{}, false],
      [{ DWS_OFFICE_DATA_CLASSES: "working,confidential" }, true],
    ] as const) {
      const own = await startFakeDws();
      try {
        const { hub } = hubWith(own, env);
        const owner = email("conf");
        const sheet = await publish(hub, owner, "xlsx", XLSX_BYTES, { data_class: "confidential" });
        const doc = await publish(hub, owner, "docx", DOCX_BYTES, { data_class: "confidential" });
        for (const [item, label] of [
          [sheet, "Excel"],
          [doc, "Word"],
        ] as const) {
          const res = await openSession(hub, item.id, session(owner));
          if (officeOpens) {
            expect(res.status, label).toBe(200);
          } else {
            expect(res.status, label).toBe(403);
            expect(await errorOf(res)).toEqual({
              code: "viewer_not_allowed",
              message: `This item's data class is not opened in the ${label} viewer; download the original instead.`,
            });
            expect(await opens(hub, owner, item.id)).toEqual([
              expect.objectContaining({ outcome: "denied", reason: "viewer_data_class" }),
            ]);
          }
        }
        expect(own.uploads, JSON.stringify(env)).toBe(officeOpens ? 2 : 0);
        expect(own.sessions, JSON.stringify(env)).toHaveLength(officeOpens ? 2 : 0);
        // The PDF viewer keeps the PDF viewer's list: a confidential PDF opens with either setting.
        const pdf = await publish(hub, owner, "pdf", PDF_BYTES, { data_class: "confidential" });
        expect((await openSession(hub, pdf.id, session(owner))).status, `pdf ${JSON.stringify(env)}`).toBe(
          200,
        );
        // A working xlsx opens with either setting.
        const working = await publish(hub, owner, "xlsx", XLSX_BYTES);
        expect((await openSession(hub, working.id, session(owner))).status).toBe(200);
      } finally {
        await own.stop();
      }
    }
  });

  it("a class refusal comes before the DWS breaker: with the breaker open, a confidential xlsx still gets 403 viewer_not_allowed and its denied audit, and nothing is reserved or sent", async () => {
    const own = await startFakeDws();
    try {
      const { hub } = hubWith(own);
      const owner = email("breaker");
      const pdf = await publish(hub, owner, "pdf", PDF_BYTES);
      // A refused key opens the breaker for this process (AUTH_BREAKER_COOLDOWN_MS).
      own.failNext("upload", { status: 401, body: { error: "unauthorized" } });
      const broken = await openSession(hub, pdf.id, session(owner));
      expect((await errorOf(broken)).code).toBe("viewer_misconfigured");
      const sheet = await publish(hub, owner, "xlsx", XLSX_BYTES, { data_class: "confidential" });
      const before = own.requests.length;
      const res = await openSession(hub, sheet.id, session(owner));
      expect(res.status).toBe(403);
      expect((await errorOf(res)).code).toBe("viewer_not_allowed");
      expect(await opens(hub, owner, sheet.id)).toEqual([
        expect.objectContaining({ outcome: "denied", reason: "viewer_data_class" }),
      ]);
      expect(own.requests.length).toBe(before);
      const rows = await t.handle.sql`SELECT 1 FROM viewer_documents WHERE item_id = ${sheet.id}`;
      expect(rows).toHaveLength(0);
      // An allowed class is still refused by the open breaker, without calling DWS.
      const working = await publish(hub, owner, "xlsx", XLSX_BYTES);
      expect((await errorOf(await openSession(hub, working.id, session(owner)))).code).toBe(
        "viewer_misconfigured",
      );
      expect(own.requests.length).toBe(before);
    } finally {
      await own.stop();
    }
  });

  it("a customer-class xlsx is 403 viewer_not_allowed, worded for Excel, and DWS sees nothing", async () => {
    const own = await startFakeDws();
    try {
      const { hub } = hubWith(own);
      const owner = email("cust");
      const item = await publish(hub, owner, "xlsx", XLSX_BYTES);
      await t.handle.sql`UPDATE items SET data_class = 'customer' WHERE id = ${item.id}`;
      const res = await openSession(hub, item.id, session(owner));
      expect(res.status).toBe(403);
      expect(await errorOf(res)).toEqual({
        code: "viewer_not_allowed",
        message: "This item's data class is not opened in the Excel viewer; download the original instead.",
      });
      expect(own.uploads).toBe(0);
      expect(own.sessions).toHaveLength(0);
      expect(await opens(hub, owner, item.id)).toEqual([
        expect.objectContaining({ outcome: "denied", reason: "viewer_data_class" }),
      ]);
    } finally {
      await own.stop();
    }
  });

  it("DWS refusing a docx's bytes answers viewer_cannot_open worded for Word, logs the kind, and does not upload again", async () => {
    const own = await startFakeDws();
    try {
      const { hub, lines } = hubWith(own);
      const owner = email("refused");
      const item = await publish(hub, owner, "docx", DOCX_BYTES);
      own.failNext("upload", { status: 415, body: { error: "unsupported_media_type" } });
      for (let i = 0; i < 2; i++) {
        const res = await openSession(hub, item.id, session(owner));
        expect(res.status).toBe(422);
        expect(await errorOf(res)).toEqual({
          code: "viewer_cannot_open",
          message: "The Word viewer could not open this file. Download the original instead.",
        });
      }
      expect(own.uploads).toBe(1);
      expect(lines.join("\n")).toContain(
        "hub: docx viewer cannot open the file: DWS upload failed: HTTP 415 (rejected): unsupported_media_type",
      );
      own.failNext("upload", { status: 503 });
      const sheet = await publish(hub, owner, "xlsx", XLSX_BYTES);
      const down = await openSession(hub, sheet.id, session(owner));
      expect(down.status).toBe(503);
      expect(await errorOf(down)).toEqual({
        code: "viewer_unavailable",
        message: "the Excel viewer is temporarily unavailable; download the original instead",
      });
    } finally {
      await own.stop();
    }
  });

  it("Office copies count toward DWS_MAX_DOCUMENTS with PDF copies: a cap full of copies in use refuses the next open", async () => {
    const own = await startFakeDws();
    try {
      const { hub } = hubWith(own, { DWS_MAX_DOCUMENTS: "2", DWS_MAX_WORKING_COPIES: "1" });
      const owner = email("cap");
      const sheet = await publish(hub, owner, "xlsx", XLSX_BYTES);
      const pdf = await publish(hub, owner, "pdf", PDF_BYTES);
      const doc = await publish(hub, owner, "docx", DOCX_BYTES);
      expect((await openSession(hub, sheet.id, session(owner))).status).toBe(200);
      expect((await openSession(hub, pdf.id, session(owner))).status).toBe(200);
      const third = await openSession(hub, doc.id, session(owner));
      expect(third.status).toBe(503);
      expect((await errorOf(third)).code).toBe("viewer_unavailable");
      expect(own.uploads).toBe(2);
      expect(own.documents.size).toBe(2);
    } finally {
      await own.stop();
    }
  });

  it("removing a person's grant deletes the xlsx copy before answering; deleting the item deletes the docx copy", async () => {
    const own = await startFakeDws();
    try {
      const { hub } = hubWith(own);
      const owner = email("rev-owner");
      const bob = email("rev-bob");
      const sheet = await publish(hub, owner, "xlsx", XLSX_BYTES);
      expect(
        (
          await hub.app.request(
            `/api/items/${sheet.id}/share`,
            json("POST", { people: [{ email: bob, role: "viewer" }] }, session(owner)),
          )
        ).status,
      ).toBe(200);
      expect((await openSession(hub, sheet.id, session(bob))).status).toBe(200);
      const last = own.sessions.at(-1)?.json as { allowed_documents: { document_id: string }[] } | undefined;
      const copy = last?.allowed_documents[0]?.document_id ?? "";
      expect(own.documents.has(copy)).toBe(true);
      const removed = await hub.app.request(
        `/api/items/${sheet.id}/grants`,
        json("DELETE", { principal: { type: "user", email: bob } }, session(owner)),
      );
      expect(removed.status).toBe(200);
      expect(own.documents.has(copy)).toBe(false);
      expect((await openSession(hub, sheet.id, session(bob))).status).toBe(404);

      const doc = await publish(hub, owner, "docx", DOCX_BYTES);
      expect((await openSession(hub, doc.id, session(owner))).status).toBe(200);
      const before = own.documents.size;
      expect(
        (await hub.app.request(`/api/items/${doc.id}`, { method: "DELETE", headers: session(owner) })).status,
      ).toBe(200);
      expect(own.documents.size).toBe(before - 1);
    } finally {
      await own.stop();
    }
  });
});
