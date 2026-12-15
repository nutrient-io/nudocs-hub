import { describe, expect, it } from "vitest";
import {
  email,
  json,
  makeHub,
  multipart,
  PDF_BYTES,
  publishHtml,
  session,
  useTestDatabase,
} from "./helpers.js";

const t = useTestDatabase();

describe("lifecycle", () => {
  it("add a version, list versions, restore creates a new version with the old bytes", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const { item, version: v1 } = await publishHtml(hub, session(owner), "Doc", "<p>one</p>");
    const add = await hub.app.request(
      `/api/items/${item.id}/versions`,
      json("POST", { kind: "html", html: "<p>two</p>", message: "second" }, session(owner)),
    );
    expect(add.status).toBe(201);
    const v2 = ((await add.json()) as { version: { id: string; number: number; parent_version_id: string } })
      .version;
    expect(v2).toMatchObject({ number: 2, parent_version_id: v1.id });

    const restore = await hub.app.request(
      `/api/items/${item.id}/restore`,
      json("POST", { version_id: v1.id }, session(owner)),
    );
    expect(restore.status).toBe(201);
    const v3 = ((await restore.json()) as { version: { id: string; number: number; message: string } })
      .version;
    expect(v3).toMatchObject({ number: 3, message: "Restored version 1" });

    const versions = (await (
      await hub.app.request(`/api/items/${item.id}/versions`, { headers: session(owner) })
    ).json()) as {
      versions: { id: string; number: number; sha256: string }[];
    };
    expect(versions.versions.map((v) => v.number)).toEqual([1, 2, 3]);
    expect(versions.versions[2]?.sha256).toBe(versions.versions[0]?.sha256);
    const content = await hub.app.request(`/api/items/${item.id}/versions/${v3.id}/content`, {
      headers: session(owner),
    });
    expect(await content.text()).toBe("<p>one</p>");
    const current = (await (
      await hub.app.request(`/api/items/${item.id}`, { headers: session(owner) })
    ).json()) as {
      item: { current_version_id: string };
    };
    expect(current.item.current_version_id).toBe(v3.id);
  });

  it("a new version must match the item's kind", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const { item } = await publishHtml(hub, session(owner));
    const pdf = await hub.app.request(
      `/api/items/${item.id}/versions`,
      multipart({ kind: "pdf", file: new Blob([PDF_BYTES as Uint8Array<ArrayBuffer>]) }, session(owner)),
    );
    expect(pdf.status).toBe(400);
    const noKind = await hub.app.request(
      `/api/items/${item.id}/versions`,
      multipart({ file: new Blob([PDF_BYTES as Uint8Array<ArrayBuffer>]) }, session(owner)),
    );
    expect(noKind.status).toBe(400);
  });

  it("delete: then every route 404s for the owner too, and the audit tombstone exists", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const { item, version } = await publishHtml(hub, session(owner));
    expect(hub.blobs.size).toBe(1);
    const del = await hub.app.request(`/api/items/${item.id}`, { method: "DELETE", headers: session(owner) });
    expect(del.status).toBe(200);
    expect(hub.blobs.size).toBe(0);
    const NOT_FOUND = { error: { code: "not_found", message: "not found" } };
    for (const [method, path, init] of [
      ["GET", `/api/items/${item.id}`, {}],
      ["GET", `/api/items/${item.id}/versions`, {}],
      ["GET", `/api/items/${item.id}/versions/${version.id}/content`, {}],
      ["GET", `/api/items/${item.id}/grants`, {}],
      ["GET", `/api/items/${item.id}/audit`, {}],
      ["DELETE", `/api/items/${item.id}`, {}],
      [
        "POST",
        `/api/items/${item.id}/versions`,
        json("POST", { kind: "html", html: "<p/>" }, session(owner)),
      ],
      ["POST", `/api/items/${item.id}/restore`, json("POST", { version_id: version.id }, session(owner))],
      ["PUT", `/api/items/${item.id}/link`, json("PUT", { mode: "organisation" }, session(owner))],
    ] as const) {
      const res = await hub.app.request(path, { method, headers: session(owner), ...init });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(await res.json()).toEqual(NOT_FOUND);
    }
    const list = (await (await hub.app.request("/api/items", { headers: session(owner) })).json()) as {
      items: unknown[];
    };
    expect(list.items).toEqual([]);
    // The tombstone is the allowed item.delete; the second DELETE above was refused and audited as denied.
    const tomb = await t.handle.sql`
      SELECT outcome, reason, detail FROM audit_events WHERE item_id = ${item.id} AND action = 'item.delete'
      ORDER BY at, id`;
    expect(tomb.map((r) => [r.outcome, r.reason])).toEqual([
      ["allowed", null],
      ["denied", "not_found"],
    ]);
    expect(tomb[0]?.detail).toMatchObject({ blobsPurged: 1, versions: 1 });
  });

  it("GET /healthz reports ok with version metadata without credentials", async () => {
    const hub = makeHub(t.db);
    const res = await hub.app.request("/healthz");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, version: "0.0.0-dev", git_sha: "dev" });
  });

  it("exposes configured APP_VERSION and short GIT_SHA on GET /healthz and GET /api/config", async () => {
    const hub = makeHub(t.db, {
      APP_VERSION: "0.1.0",
      GIT_SHA: "ABC1234567890DEF1234567890ABCDEF12345678",
    });
    const health = await hub.app.request("/healthz");
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, version: "0.1.0", git_sha: "abc1234" });

    const cfg = await hub.app.request("/api/config", { headers: session(email("version-cfg")) });
    expect(cfg.status).toBe(200);
    const body = (await cfg.json()) as { version: string; git_sha: string };
    expect(body.version).toBe("0.1.0");
    expect(body.git_sha).toBe("abc1234");
  });
});
