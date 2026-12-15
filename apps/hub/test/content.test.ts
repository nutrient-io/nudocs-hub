import { sha256Hex } from "@artifact-hub/core";
import { describe, expect, it } from "vitest";
import { BridgeService } from "../src/bridge.js";
import { safeFilename } from "../src/filename.js";
import * as ops from "../src/ops.js";
import { STORED_MEDIA_TYPE } from "../src/validate.js";
import { WaitService } from "../src/waits.js";
import {
  DOCX_BYTES,
  email,
  makeHub,
  makeZip,
  multipart,
  PDF_BYTES,
  publishHtml,
  session,
  useTestDatabase,
  XLSX_BYTES,
} from "./helpers.js";

const t = useTestDatabase();
const blob = (bytes: Uint8Array) => new Blob([bytes as Uint8Array<ArrayBuffer>]);

const SECURITY = {
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
  "content-security-policy": "sandbox; default-src 'none'",
  "cross-origin-resource-policy": "same-origin",
  "referrer-policy": "no-referrer",
};

function headersOf(res: Response): Record<string, string> {
  return Object.fromEntries([...res.headers.entries()]);
}

describe("content safety", () => {
  it("html content is served as text/plain with the sandbox CSP and nosniff, never text/html (exact headers)", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const { item, version } = await publishHtml(
      hub,
      session(owner),
      "Page",
      "<script>alert(document.cookie)</script>",
    );
    const res = await hub.app.request(`/api/items/${item.id}/versions/${version.id}/content`, {
      headers: session(owner),
    });
    expect(res.status).toBe(200);
    expect(headersOf(res)).toEqual({
      ...SECURITY,
      "content-type": "text/plain; charset=utf-8",
      "content-length": String(
        new TextEncoder().encode("<script>alert(document.cookie)</script>").byteLength,
      ),
    });
    const dl = await hub.app.request(`/api/items/${item.id}/versions/${version.id}/content?download=1`, {
      headers: session(owner),
    });
    expect(headersOf(dl)).toEqual({
      ...SECURITY,
      "content-type": "text/plain; charset=utf-8",
      "content-length": res.headers.get("content-length"),
      "content-disposition": `attachment; filename="Page.html"; filename*=UTF-8''Page.html`,
    });
  });

  it("each kind gets a fixed media type; only pdf is inline; download=1 is always an attachment", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const expected = {
      pdf: ["application/pdf", "inline"],
      docx: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "attachment"],
      xlsx: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "attachment"],
    } as const;
    const bytes = { pdf: PDF_BYTES, docx: DOCX_BYTES, xlsx: XLSX_BYTES };
    for (const kind of ["pdf", "docx", "xlsx"] as const) {
      const pub = (await (
        await hub.app.request(
          "/api/items",
          multipart({ kind, title: "Report", file: blob(bytes[kind]) }, session(owner)),
        )
      ).json()) as { item: { id: string }; version: { id: string } };
      const url = `/api/items/${pub.item.id}/versions/${pub.version.id}/content`;
      const open = await hub.app.request(url, { headers: session(owner) });
      expect(headersOf(open)).toEqual({
        ...SECURITY,
        "content-type": expected[kind][0],
        "content-length": String(bytes[kind].byteLength),
        "content-disposition": `${expected[kind][1]}; filename="Report.${kind}"; filename*=UTF-8''Report.${kind}`,
      });
      const dl = await hub.app.request(`${url}?download=1`, { headers: session(owner) });
      expect(dl.headers.get("content-disposition")).toBe(
        `attachment; filename="Report.${kind}"; filename*=UTF-8''Report.${kind}`,
      );
      expect(dl.headers.get("content-type")).toBe(expected[kind][0]);
    }
  });

  it("the filename header is safe for titles with quotes, newlines, ../ and non-ASCII", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const titles = [
      'He said "hi"; filename="evil.exe"',
      "line one\r\nSet-Cookie: pwned=1",
      "../../etc/passwd",
      "..\\..\\windows\\system32",
      "Grüße – 東京 report",
      "‮gnp.exe",
      "...",
    ];
    for (const title of titles) {
      const { item, version } = await publishHtml(hub, session(owner), title);
      const res = await hub.app.request(`/api/items/${item.id}/versions/${version.id}/content?download=1`, {
        headers: session(owner),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("set-cookie")).toBeNull();
      const cd = res.headers.get("content-disposition") ?? "";
      const m = /^attachment; filename="([\x20-\x7e]*)"; filename\*=UTF-8''([A-Za-z0-9%._~!-]+)$/.exec(cd);
      expect(m, `${JSON.stringify(title)} -> ${cd}`).not.toBeNull();
      const ascii = m?.[1] ?? "";
      const unicode = decodeURIComponent(m?.[2] ?? "");
      for (const name of [ascii, unicode]) {
        expect(name).not.toMatch(/[\\/"]/);
        expect(
          [...name].filter((ch) => (ch.codePointAt(0) ?? 0) < 0x20 || ch === "\u007f" || ch === "\u202e"),
        ).toEqual([]);
        expect(name).not.toContain("..");
        expect(name.startsWith(".")).toBe(false);
        expect(name.endsWith(".html")).toBe(true);
      }
    }
    expect(safeFilename("Grüße – 東京 report", "pdf")).toBe("Grüße – 東京 report.pdf");
    expect(safeFilename("../../etc/passwd", "pdf")).toBe("etc_passwd.pdf");
    expect(safeFilename("...", "html")).toBe("download.html");
  });

  it("download=1 audits `download`, a plain read audits `open` (via the audit route)", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const { item, version } = await publishHtml(hub, session(owner));
    const url = `/api/items/${item.id}/versions/${version.id}/content`;
    await hub.app.request(url, { headers: session(owner) });
    await hub.app.request(`${url}?download=1`, { headers: session(owner) });
    const audit = (await (
      await hub.app.request(`/api/items/${item.id}/audit`, { headers: session(owner) })
    ).json()) as {
      events: { action: string; outcome: string; version_id: string | null }[];
    };
    expect(audit.events.map((e) => e.action)).toEqual(["item.download", "item.open", "item.publish"]);
    expect(
      audit.events.slice(0, 2).every((e) => e.outcome === "allowed" && e.version_id === version.id),
    ).toBe(true);
  });

  it("JSON API responses carry nosniff, no-referrer and no-store, including errors", async () => {
    const hub = makeHub(t.db);
    for (const res of [
      await hub.app.request("/api/me", { headers: session(email("u")) }),
      await hub.app.request("/api/me"),
      await hub.app.request("/healthz"),
    ]) {
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("cache-control")).toBe("no-store, no-transform");
      expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    }
  });

  it("/content and ops.read never leak an earlier shared blob's media_type across kinds (M6c Q6)", async () => {
    const hub = makeHub(t.db);
    const owner = email("content-shared");

    const sharedPdf = new TextEncoder().encode("%PDF-1.7\n% utf8-and-pdf\n%%EOF\n");
    const htmlPub = await hub.app.request(
      "/api/items",
      multipart({ kind: "html", title: "HtmlFirst", file: blob(sharedPdf) }, session(owner)),
    );
    expect(htmlPub.status).toBe(201);
    const pdfPub = (await (
      await hub.app.request(
        "/api/items",
        multipart({ kind: "pdf", title: "PdfSecond", file: blob(sharedPdf) }, session(owner)),
      )
    ).json()) as { item: { id: string }; version: { id: string } };

    const xml = (x: string) => new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>${x}`);
    const dualOffice = makeZip([
      { name: "[Content_Types].xml", data: xml("<Types/>") },
      { name: "_rels/.rels", data: xml("<Relationships/>") },
      { name: "word/document.xml", data: xml("<w:document/>") },
      { name: "xl/workbook.xml", data: xml("<workbook/>") },
    ]);
    expect(
      (
        await hub.app.request(
          "/api/items",
          multipart({ kind: "docx", title: "DocxFirst", file: blob(dualOffice) }, session(owner)),
        )
      ).status,
    ).toBe(201);
    const xlsxPub = (await (
      await hub.app.request(
        "/api/items",
        multipart({ kind: "xlsx", title: "XlsxSecond", file: blob(dualOffice) }, session(owner)),
      )
    ).json()) as { item: { id: string }; version: { id: string } };

    // Confirm the shared blobs rows hold the earlier writers' types.
    const [b1] = await t.handle.sql<{ media_type: string }[]>`
      SELECT media_type FROM blobs WHERE sha256 = ${sha256Hex(sharedPdf)}`;
    const [b2] = await t.handle.sql<{ media_type: string }[]>`
      SELECT media_type FROM blobs WHERE sha256 = ${sha256Hex(dualOffice)}`;
    expect(b1?.media_type).toBe("text/html");
    expect(b2?.media_type).toBe(STORED_MEDIA_TYPE.docx);

    const [ownerRow] = await t.handle.sql<{ org_id: string; id: string }[]>`
      SELECT org_id, id FROM users WHERE email = ${owner}`;
    const principal = {
      kind: "user" as const,
      orgId: ownerRow?.org_id as string,
      userId: ownerRow?.id as string,
    };
    const ctx: ops.OpsContext = {
      config: hub.config,
      deps: { db: t.db, blobs: hub.blobs },
      waits: new WaitService(),
      served: new Set(),
      bridgeMethods: new Map(),
      bridge: new BridgeService(hub.config),
    };

    for (const [pub, expectedType] of [
      [pdfPub, STORED_MEDIA_TYPE.pdf],
      [xlsxPub, STORED_MEDIA_TYPE.xlsx],
    ] as const) {
      const readRes = await ops.read(ctx, principal, pub.item.id, pub.version.id, "open");
      expect(readRes.read.mediaType).toBe(expectedType);

      const url = `/api/items/${pub.item.id}/versions/${pub.version.id}/content`;
      const open = await hub.app.request(url, { headers: session(owner) });
      expect(open.status).toBe(200);
      expect(open.headers.get("content-type")).toBe(expectedType);
      const dl = await hub.app.request(`${url}?download=1`, { headers: session(owner) });
      expect(dl.status).toBe(200);
      expect(dl.headers.get("content-type")).toBe(expectedType);
    }
  });
});
