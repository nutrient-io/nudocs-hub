import { DwsViewerClient, ITEM_MEDIA_TYPE, sha256Hex } from "@artifact-hub/core";
import { startFakeDws } from "@artifact-hub/core/testing";
import { describe, expect, it } from "vitest";
import { BridgeService } from "../src/bridge.js";
import * as ops from "../src/ops.js";
import { STORED_MEDIA_TYPE } from "../src/validate.js";
import { WaitService } from "../src/waits.js";
import {
  agentFor,
  countingStream,
  DOCX_BYTES,
  devAgent,
  email,
  json,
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

const HTML_BYTES = new TextEncoder().encode("<!doctype html><h1>Grüße</h1><script>alert(1)</script>\n");
const FIXTURES = { html: HTML_BYTES, pdf: PDF_BYTES, docx: DOCX_BYTES, xlsx: XLSX_BYTES } as const;
type Kind = keyof typeof FIXTURES;

const blob = (bytes: Uint8Array) => new Blob([bytes as Uint8Array<ArrayBuffer>]);
const RANDOM_ITEM = "itm_0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const RANDOM_VERSION = "ver_0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";

async function publishFile(
  hub: ReturnType<typeof makeHub>,
  headers: Record<string, string>,
  kind: Kind,
  bytes = FIXTURES[kind],
) {
  return hub.app.request("/api/items", multipart({ kind, title: `A ${kind}`, file: blob(bytes) }, headers));
}

describe("publish and read back", () => {
  for (const kind of ["html", "pdf", "docx", "xlsx"] as const) {
    it(`${kind} publishes by multipart and reads back byte-identical`, async () => {
      const hub = makeHub(t.db);
      const owner = email("owner");
      const res = await publishFile(hub, session(owner), kind);
      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        item: { id: string; kind: string; role: string };
        version: { id: string; number: number; size: number };
        url: string;
      };
      expect(body.item).toMatchObject({ kind, role: "owner" });
      expect(body.version).toMatchObject({ number: 1, size: FIXTURES[kind].byteLength });
      expect(body.url).toBe(`${hub.config.appOrigin}/i/${body.item.id}`);
      const content = await hub.app.request(
        `/api/items/${body.item.id}/versions/${body.version.id}/content`,
        {
          headers: session(owner),
        },
      );
      expect(content.status).toBe(200);
      expect(new Uint8Array(await content.arrayBuffer())).toEqual(FIXTURES[kind]);
    });
  }

  it("returns canonical ULID links and redirects previously issued item and version links", async () => {
    const hub = makeHub(t.db);
    const owner = session(email("legacy-link"));
    const published = await publishFile(hub, owner, "html");
    expect(published.status).toBe(201);
    const { item, version, url } = (await published.json()) as {
      item: { id: string };
      version: { id: string };
      url: string;
    };
    expect(new URL(url).pathname).toBe(`/i/${item.id}`);
    const [stored] = await t.handle.sql<{ item: string; version: string }[]>`
      SELECT id::text AS item, current_version_id::text AS version FROM items WHERE id = ${item.id}`;
    const oldItem = `itm_${stored?.item}`;
    const oldVersion = `ver_${stored?.version}`;
    const alias = await hub.app.request(`/i/${oldItem}?v=${oldVersion}`, { headers: owner });
    expect(alias.status).toBe(308);
    expect(alias.headers.get("location")).toBe(`/i/${item.id}?v=${version.id}`);
    const content = await hub.app.request(`/api/items/${oldItem}/versions/${oldVersion}/content`, {
      headers: owner,
    });
    expect(content.status).toBe(200);
    expect(new Uint8Array(await content.arrayBuffer())).toEqual(HTML_BYTES);
  });

  it("the JSON html form publishes, records declared capabilities, and returns the url", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const res = await hub.app.request(
      "/api/items",
      json(
        "POST",
        {
          kind: "html",
          title: "Poll",
          html: "<p>vote</p>",
          message: "first",
          capabilities: ["state", "viewer"],
        },
        session(owner),
      ),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      item: { id: string };
      version: { id: string; message: string; blobs: { role: string }[] };
      url: string;
    };
    expect(body.version.message).toBe("first");
    expect(body.version.blobs.map((b) => b.role)).toEqual(["capabilities", "original"]);
    const content = await hub.app.request(`/api/items/${body.item.id}/versions/${body.version.id}/content`, {
      headers: session(owner),
    });
    expect(await content.text()).toBe("<p>vote</p>");
    const bad = await hub.app.request(
      "/api/items",
      json("POST", { kind: "html", title: "x", html: "<p/>", capabilities: ["network"] }, session(owner)),
    );
    expect(bad.status).toBe(400);
  });

  it("titles must be 1-200 characters and data_class customer is refused with 422", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    for (const title of ["", "   ", "x".repeat(201)]) {
      const res = await hub.app.request(
        "/api/items",
        json("POST", { kind: "html", title, html: "<p/>" }, session(owner)),
      );
      expect(res.status, JSON.stringify(title)).toBe(400);
    }
    expect(
      (
        await hub.app.request(
          "/api/items",
          json("POST", { kind: "html", title: "x".repeat(200), html: "<p/>" }, session(owner)),
        )
      ).status,
    ).toBe(201);
    const customer = await hub.app.request(
      "/api/items",
      json("POST", { kind: "html", title: "c", html: "<p/>", data_class: "customer" }, session(owner)),
    );
    expect(customer.status).toBe(422);
    expect(((await customer.json()) as { error: { code: string } }).error.code).toBe(
      "data_class_not_enabled",
    );
  });
});

describe("kind must match the bytes", () => {
  const cases: [Kind, Uint8Array, string][] = [
    ["pdf", HTML_BYTES, "an HTML file as pdf"],
    ["pdf", DOCX_BYTES, "a ZIP as pdf"],
    [
      "docx",
      makeZip([{ name: "word/other.xml", data: new Uint8Array([1]) }]),
      "a ZIP without word/document.xml as docx",
    ],
    ["docx", XLSX_BYTES, "an xlsx as docx"],
    ["docx", PDF_BYTES, "a PDF as docx"],
    ["xlsx", DOCX_BYTES, "a docx as xlsx"],
    [
      "xlsx",
      new TextEncoder().encode("PK\u0003\u0004 not really a zip xl/workbook.xml"),
      "a fake ZIP header naming the part",
    ],
    ["html", new Uint8Array([0x3c, 0x70, 0x3e, 0xff, 0xfe, 0x3c]), "invalid UTF-8 as html"],
  ];
  for (const [kind, bytes, label] of cases) {
    it(`rejects ${label} with 400`, async () => {
      const hub = makeHub(t.db);
      const res = await publishFile(hub, session(email("owner")), kind, bytes);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("invalid");
    });
  }

  it("a docx whose part claims a 4 GiB inflated size is classified by its names only (nothing is decompressed)", async () => {
    const hub = makeHub(t.db);
    const bomb = makeZip([
      { name: "[Content_Types].xml", data: new Uint8Array([0x3c]) },
      { name: "word/document.xml", data: new Uint8Array(64).fill(0xff), method: 8, declaredSize: 0xfffffffe },
    ]);
    const started = Date.now();
    const res = await publishFile(hub, session(email("owner")), "docx", bomb);
    expect(res.status).toBe(201);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe("size limits", () => {
  it("an oversize streamed body is refused with 413 without reading the whole body", async () => {
    const hub = makeHub(t.db, { MAX_UPLOAD_BYTES: String(1024 * 1024), MAX_HTML_BYTES: String(512 * 1024) });
    const total = 64 * 1024 * 1024;
    const { stream, state } = countingStream(total);
    const res = await hub.app.request(
      new Request("http://localhost/api/items", {
        method: "POST",
        headers: { ...session(email("owner")), "Content-Type": "multipart/form-data; boundary=x" },
        body: stream,
        duplex: "half",
      } as RequestInit),
    );
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("too_large");
    expect(state.pulled).toBeLessThanOrEqual(1024 * 1024 + 4 * 64 * 1024);
    expect(state.pulled).toBeLessThan(total);
  });

  it("a declared Content-Length over the limit is refused before any byte is read", async () => {
    const hub = makeHub(t.db, { MAX_UPLOAD_BYTES: String(1024 * 1024), MAX_HTML_BYTES: String(512 * 1024) });
    const { stream, state } = countingStream(8 * 1024 * 1024);
    const res = await hub.app.request(
      new Request("http://localhost/api/items", {
        method: "POST",
        headers: {
          ...session(email("owner")),
          "Content-Type": "application/json",
          "Content-Length": String(8 * 1024 * 1024),
        },
        body: stream,
        duplex: "half",
      } as RequestInit),
    );
    expect(res.status).toBe(413);
    expect(state.pulled).toBeLessThanOrEqual(64 * 1024);
  });

  it("html over MAX_HTML_BYTES is refused with 413; a body within the limit is accepted", async () => {
    const hub = makeHub(t.db, { MAX_UPLOAD_BYTES: String(1024 * 1024), MAX_HTML_BYTES: String(1000) });
    const owner = email("owner");
    const big = await hub.app.request(
      "/api/items",
      json("POST", { kind: "html", title: "big", html: "x".repeat(1001) }, session(owner)),
    );
    expect(big.status).toBe(413);
    const ok = await hub.app.request(
      "/api/items",
      json("POST", { kind: "html", title: "ok", html: "x".repeat(1000) }, session(owner)),
    );
    expect(ok.status).toBe(201);
  });
});

describe("access", () => {
  it("a second user gets 404 for item, versions, content, grants and audit of a private item, identical to a random id", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const stranger = email("stranger");
    const { item, version } = await publishHtml(hub, session(owner));
    const paths = (id: string, v: string) => [
      ["GET", `/api/items/${id}`],
      ["GET", `/api/items/${id}/versions`],
      ["GET", `/api/items/${id}/versions/${v}/content`],
      ["GET", `/api/items/${id}/versions/${v}/content?download=1`],
      ["GET", `/api/items/${id}/grants`],
      ["GET", `/api/items/${id}/audit`],
      ["DELETE", `/api/items/${id}`],
    ];
    const real = paths(item.id, version.id);
    const random = paths(RANDOM_ITEM, RANDOM_VERSION);
    for (let i = 0; i < real.length; i++) {
      const [method, path] = real[i] as [string, string];
      const [, randomPath] = random[i] as [string, string];
      const a = await hub.app.request(path, { method, headers: session(stranger) });
      const b = await hub.app.request(randomPath, { method, headers: session(stranger) });
      expect(a.status, path).toBe(404);
      expect(b.status, randomPath).toBe(404);
      const [ta, tb] = [await a.text(), await b.text()];
      expect(ta).toBe(tb);
      expect(JSON.parse(ta)).toEqual({ error: { code: "not_found", message: "not found" } });
      expect([...a.headers.entries()]).toEqual([...b.headers.entries()]);
    }
    // State-changing routes too.
    for (const [path, init] of [
      [`/api/items/${item.id}`, json("PATCH", { title: "Renamed" }, session(stranger))],
      [`/api/items/${item.id}/versions`, json("POST", { kind: "html", html: "<p/>" }, session(stranger))],
      [`/api/items/${item.id}/restore`, json("POST", { version_id: version.id }, session(stranger))],
      [
        `/api/items/${item.id}/grants`,
        json("PUT", { principal: { type: "org" }, role: "viewer" }, session(stranger)),
      ],
      [`/api/items/${item.id}/link`, json("PUT", { mode: "organisation" }, session(stranger))],
    ] as const) {
      const res = await hub.app.request(path, init);
      expect(res.status, path).toBe(404);
      expect(await res.json()).toEqual({ error: { code: "not_found", message: "not found" } });
    }
  });

  it("PATCH /api/items/:id renames for owner/editor/publish-agent, refuses viewer/commenter/read-agent/stranger/CSRF, and updates downloads & search", async () => {
    const hub = makeHub(t.db);
    const owner = email("rename-owner");
    const editor = email("rename-editor");
    const viewer = email("rename-viewer");
    const commenter = email("rename-commenter");
    const stranger = email("rename-stranger");

    const { item, version } = await publishHtml(hub, session(owner), "Initial Title");
    await hub.app.request(
      `/api/items/${item.id}/grants`,
      json("PUT", { principal: { type: "user", email: editor }, role: "editor" }, session(owner)),
    );
    await hub.app.request(
      `/api/items/${item.id}/grants`,
      json("PUT", { principal: { type: "user", email: viewer }, role: "viewer" }, session(owner)),
    );
    await hub.app.request(
      `/api/items/${item.id}/grants`,
      json("PUT", { principal: { type: "user", email: commenter }, role: "commenter" }, session(owner)),
    );

    // Browser CSRF check: PATCH without X-Hub-Request is refused 403.
    const csrfBad = await hub.app.request(`/api/items/${item.id}`, {
      method: "PATCH",
      headers: { "X-Dev-User": owner, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "No CSRF" }),
    });
    expect(csrfBad.status).toBe(403);

    // Stranger gets uniform 404 identical to a random id.
    const sReal = await hub.app.request(
      `/api/items/${item.id}`,
      json("PATCH", { title: "Steal" }, session(stranger)),
    );
    const sRand = await hub.app.request(
      `/api/items/${RANDOM_ITEM}`,
      json("PATCH", { title: "Steal" }, session(stranger)),
    );
    expect(sReal.status).toBe(404);
    expect(await sReal.text()).toBe(await sRand.text());

    // Viewer & commenter get 403.
    expect(
      (await hub.app.request(`/api/items/${item.id}`, json("PATCH", { title: "Nope" }, session(viewer))))
        .status,
    ).toBe(403);
    expect(
      (await hub.app.request(`/api/items/${item.id}`, json("PATCH", { title: "Nope" }, session(commenter))))
        .status,
    ).toBe(403);

    // CLI agent without publish scope gets 403; with publish scope succeeds.
    expect(
      (
        await hub.app.request(
          `/api/cli/items/${item.id}`,
          json("PATCH", { title: "Agent No Scope" }, devAgent(owner, ["read", "comment"])),
        )
      ).status,
    ).toBe(403);

    const byOwner = await hub.app.request(
      `/api/items/${item.id}`,
      json("PATCH", { title: "  Renamed by Owner  " }, session(owner)),
    );
    expect(byOwner.status).toBe(200);
    const ownerBody = (await byOwner.json()) as {
      item: { id: string; title: string; current_version_id: string; current_version_number: number };
      url: string;
    };
    expect(ownerBody.item).toMatchObject({
      id: item.id,
      title: "Renamed by Owner",
      current_version_id: version.id,
      current_version_number: 1,
    });
    expect(ownerBody.url).toBe(`${hub.config.appOrigin}/i/${item.id}`);

    // Editor succeeds via browser session; CLI agent with publish succeeds via /api/cli/items/:id.
    const byEditor = await hub.app.request(
      `/api/items/${item.id}`,
      json("PATCH", { title: "Renamed by Editor" }, session(editor)),
    );
    expect(byEditor.status).toBe(200);
    expect(((await byEditor.json()) as { item: { title: string } }).item.title).toBe("Renamed by Editor");

    const byCli = await hub.app.request(
      `/api/cli/items/${item.id}`,
      json("PATCH", { title: "Board Deck Final" }, devAgent(owner, ["read", "publish"])),
    );
    expect(byCli.status).toBe(200);
    expect(((await byCli.json()) as { item: { title: string } }).item.title).toBe("Board Deck Final");

    // Strict schema rejects unknown fields and bad titles.
    for (const badBody of [
      { title: "" },
      { title: "   " },
      { title: "x".repeat(201) },
      { title: "ok", extra: 1 },
      {},
    ]) {
      const bad = await hub.app.request(`/api/items/${item.id}`, json("PATCH", badBody, session(owner)));
      expect(bad.status, JSON.stringify(badBody)).toBe(400);
    }

    // Search, list, versions (still 1), and download filename reflect the new title.
    const versions = (await (
      await hub.app.request(`/api/items/${item.id}/versions`, { headers: session(owner) })
    ).json()) as { versions: unknown[] };
    expect(versions.versions).toHaveLength(1);

    const search = (await (
      await hub.app.request("/api/search?q=Board+Deck+Final", { headers: session(owner) })
    ).json()) as { items: { id: string; title: string }[] };
    expect(search.items).toEqual([expect.objectContaining({ id: item.id, title: "Board Deck Final" })]);

    const dl = await hub.app.request(`/api/items/${item.id}/versions/${version.id}/content?download=1`, {
      headers: session(owner),
    });
    expect(dl.headers.get("content-disposition")).toContain("Board Deck Final.html");
  });

  it("a viewer can read content but cannot add a version (403)", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const viewer = email("viewer");
    const { item, version } = await publishHtml(hub, session(owner));
    const share = await hub.app.request(
      `/api/items/${item.id}/grants`,
      json("PUT", { principal: { type: "user", email: viewer }, role: "viewer" }, session(owner)),
    );
    expect(share.status).toBe(200);
    const content = await hub.app.request(`/api/items/${item.id}/versions/${version.id}/content`, {
      headers: session(viewer),
    });
    expect(content.status).toBe(200);
    const add = await hub.app.request(
      `/api/items/${item.id}/versions`,
      json("POST", { kind: "html", html: "<p>v2</p>" }, session(viewer)),
    );
    expect(add.status).toBe(403);
  });

  it("organisation link mode lets a same-org user open by id, but the item is absent from their list", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const colleague = email("colleague");
    const { item, version } = await publishHtml(hub, session(owner));
    const link = await hub.app.request(
      `/api/items/${item.id}/link`,
      json("PUT", { mode: "organisation" }, session(owner)),
    );
    expect(await link.json()).toEqual({ link: { mode: "organisation", role: "viewer" } });
    const get = await hub.app.request(`/api/items/${item.id}`, { headers: session(colleague) });
    expect(get.status).toBe(200);
    expect(((await get.json()) as { item: { role: string } }).item.role).toBe("viewer");
    expect(
      (
        await hub.app.request(`/api/items/${item.id}/versions/${version.id}/content`, {
          headers: session(colleague),
        })
      ).status,
    ).toBe(200);
    const list = (await (await hub.app.request("/api/items", { headers: session(colleague) })).json()) as {
      items: unknown[];
    };
    expect(list.items).toEqual([]);
  });

  it("a delegated agent with only `read` cannot publish (403); with `publish` it can, owned by its person", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const reader = devAgent(owner, ["read"]);
    const res = await hub.app.request(
      "/api/cli/items",
      json("POST", { kind: "html", title: "x", html: "<p/>" }, reader),
    );
    expect(res.status).toBe(403);
    const publisher = await agentFor(hub, owner, ["publish"]);
    const ok = await hub.app.request(
      "/api/cli/items",
      json("POST", { kind: "html", title: "x", html: "<p/>" }, publisher.headers),
    );
    expect(ok.status).toBe(201);
    const body = (await ok.json()) as {
      item: { owner_user_id: string };
      version: { actor_agent_id: string };
    };
    expect(body.version.actor_agent_id).toBe(publisher.agent_id);
    const meRes = (await (await hub.app.request("/api/me", { headers: session(owner) })).json()) as {
      user: { id: string };
    };
    expect(body.item.owner_user_id).toBe(meRes.user.id);
  });

  it("a delegated agent cannot delete an item, even one its person owns", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const headers = devAgent(owner, ["read", "comment", "publish", "share"]);
    const { item } = await publishHtml(hub, headers);
    const res = await hub.app.request(`/api/cli/items/${item.id}`, { method: "DELETE", headers });
    expect(res.status).toBe(403);
    expect((await hub.app.request(`/api/items/${item.id}`, { headers: session(owner) })).status).toBe(200);
  });

  it("lists visible items newest first with a cursor and limit <= 100", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await publishHtml(hub, session(owner), `p${i}`)).item.id);
    const p1 = (await (await hub.app.request("/api/items?limit=3", { headers: session(owner) })).json()) as {
      items: { id: string }[];
      next_cursor: string;
    };
    const p2 = (await (
      await hub.app.request(`/api/items?limit=3&cursor=${p1.next_cursor}`, { headers: session(owner) })
    ).json()) as { items: { id: string }[]; next_cursor: string | null };
    expect([...p1.items, ...p2.items].map((i) => i.id)).toEqual([...ids].reverse());
    expect(p2.next_cursor).toBeNull();
    expect((await hub.app.request("/api/items?limit=101", { headers: session(owner) })).status).toBe(400);
    expect((await hub.app.request("/api/items?cursor=bogus", { headers: session(owner) })).status).toBe(400);
  });

  it("base_version enforces optimistic concurrency on multipart and JSON updates, rejects empty string, and is refused on publish", async () => {
    const hub = makeHub(t.db);
    const owner = email("basever-owner");

    // Refused 400 invalid on publish (both multipart and JSON).
    const pubMp = await hub.app.request(
      "/api/items",
      multipart(
        { kind: "docx", title: "Bad pub", base_version: RANDOM_VERSION, file: blob(DOCX_BYTES) },
        session(owner),
      ),
    );
    expect(pubMp.status).toBe(400);
    expect(await pubMp.json()).toMatchObject({ error: { code: "invalid" } });

    const pubJson = await hub.app.request(
      "/api/items",
      json(
        "POST",
        { kind: "html", title: "Bad pub json", html: "<p>hi</p>", base_version: RANDOM_VERSION },
        session(owner),
      ),
    );
    expect(pubJson.status).toBe(400);
    expect(await pubJson.json()).toMatchObject({ error: { code: "invalid" } });

    // Publish DOCX and HTML items.
    const docxPub = await publishFile(hub, session(owner), "docx");
    expect(docxPub.status).toBe(201);
    const docx = (await docxPub.json()) as { item: { id: string }; version: { id: string; number: number } };

    const htmlPub = await publishHtml(hub, session(owner), "HTML base");
    const htmlV1 = htmlPub.version.id;

    // Empty base_version is rejected 400 invalid (not silently ignored).
    const emptyMp = await hub.app.request(
      `/api/items/${docx.item.id}/versions`,
      multipart({ base_version: "", file: blob(DOCX_BYTES) }, session(owner)),
    );
    expect(emptyMp.status).toBe(400);
    expect(await emptyMp.json()).toMatchObject({ error: { code: "invalid" } });

    const emptyJson = await hub.app.request(
      `/api/items/${htmlPub.item.id}/versions`,
      json("POST", { kind: "html", html: "<p>v2</p>", base_version: "" }, session(owner)),
    );
    expect(emptyJson.status).toBe(400);
    expect(await emptyJson.json()).toMatchObject({ error: { code: "invalid" } });

    // Matching base_version succeeds on both multipart DOCX and JSON HTML.
    const docxV2Res = await hub.app.request(
      `/api/items/${docx.item.id}/versions`,
      multipart({ base_version: docx.version.id, file: blob(DOCX_BYTES) }, session(owner)),
    );
    expect(docxV2Res.status).toBe(201);
    const docxV2 = ((await docxV2Res.json()) as { version: { id: string; number: number } }).version;
    expect(docxV2.number).toBe(2);

    const htmlV2Res = await hub.app.request(
      `/api/items/${htmlPub.item.id}/versions`,
      json("POST", { kind: "html", html: "<p>v2</p>", base_version: htmlV1 }, session(owner)),
    );
    expect(htmlV2Res.status).toBe(201);
    const htmlV2 = ((await htmlV2Res.json()) as { version: { id: string; number: number } }).version;
    expect(htmlV2.number).toBe(2);

    // Stale base_version returns 409 stale_base naming current_version.
    const staleDocx = await hub.app.request(
      `/api/items/${docx.item.id}/versions`,
      multipart({ base_version: docx.version.id, file: blob(DOCX_BYTES) }, session(owner)),
    );
    expect(staleDocx.status).toBe(409);
    expect(await staleDocx.json()).toMatchObject({
      error: { code: "stale_base", current_version: { id: docxV2.id, number: 2 } },
    });

    const staleHtml = await hub.app.request(
      `/api/items/${htmlPub.item.id}/versions`,
      json("POST", { kind: "html", html: "<p>v3</p>", base_version: htmlV1 }, session(owner)),
    );
    expect(staleHtml.status).toBe(409);
    expect(await staleHtml.json()).toMatchObject({
      error: { code: "stale_base", current_version: { id: htmlV2.id, number: 2 } },
    });

    // Foreign item's version id returns the exact same 409 stale_base (no cross-item existence leak).
    const foreign = await hub.app.request(
      `/api/items/${docx.item.id}/versions`,
      multipart({ base_version: htmlV2.id, file: blob(DOCX_BYTES) }, session(owner)),
    );
    expect(foreign.status).toBe(409);
    expect(await foreign.json()).toMatchObject({
      error: { code: "stale_base", current_version: { id: docxV2.id, number: 2 } },
    });
  });

  it("ops.get, ops.getDetails, ops.read, /versions, /content, and viewer upload use canonical kind media types despite shared blobs (M6c Q6)", async () => {
    const fake = await startFakeDws();
    try {
      const client = new DwsViewerClient({ apiKey: fake.apiKey, baseUrl: fake.url, timeoutMs: 5_000 });
      const hub = makeHub(t.db, { DWS_API_KEY: fake.apiKey }, { dws: client });
      const owner = email("shared");

      // Valid UTF-8 bytes that also begin with %PDF-, accepted as both html and pdf.
      const sharedPdfBytes = new TextEncoder().encode("%PDF-1.7\n% shared across html and pdf\n%%EOF\n");
      const htmlFirst = await publishFile(hub, session(owner), "html", sharedPdfBytes);
      expect(htmlFirst.status).toBe(201);
      const pdfSecond = await publishFile(hub, session(owner), "pdf", sharedPdfBytes);
      expect(pdfSecond.status).toBe(201);
      const pdfBody = (await pdfSecond.json()) as {
        item: { id: string; kind: string };
        version: { id: string; blobs: { role: string; media_type: string }[] };
      };

      // Dual-part OOXML zip accepted as both docx and xlsx.
      const xml = (x: string) => new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>${x}`);
      const dualOffice = makeZip([
        { name: "[Content_Types].xml", data: xml("<Types/>") },
        { name: "_rels/.rels", data: xml("<Relationships/>") },
        { name: "word/document.xml", data: xml("<w:document/>") },
        { name: "xl/workbook.xml", data: xml("<workbook/>") },
      ]);
      expect((await publishFile(hub, session(owner), "docx", dualOffice)).status).toBe(201);
      const xlsxRes = await publishFile(hub, session(owner), "xlsx", dualOffice);
      expect(xlsxRes.status).toBe(201);
      const xlsxBody = (await xlsxRes.json()) as {
        item: { id: string; kind: string };
        version: { id: string; blobs: { role: string; media_type: string }[] };
      };

      // Verify the shared blobs rows kept the first writers' upload hints.
      const [pdfBlob] = await t.handle.sql<{ media_type: string }[]>`
        SELECT media_type FROM blobs WHERE sha256 = ${sha256Hex(sharedPdfBytes)}`;
      const [officeBlob] = await t.handle.sql<{ media_type: string }[]>`
        SELECT media_type FROM blobs WHERE sha256 = ${sha256Hex(dualOffice)}`;
      expect(pdfBlob?.media_type).toBe("text/html");
      expect(officeBlob?.media_type).toBe(STORED_MEDIA_TYPE.docx);
      expect(STORED_MEDIA_TYPE).toBe(ITEM_MEDIA_TYPE);

      // Publish response and /versions report each version's own canonical media type.
      expect(pdfBody.version.blobs).toEqual([
        expect.objectContaining({ role: "original", media_type: "application/pdf" }),
      ]);
      expect(xlsxBody.version.blobs).toEqual([
        expect.objectContaining({ role: "original", media_type: STORED_MEDIA_TYPE.xlsx }),
      ]);

      const pdfVersions = (await (
        await hub.app.request(`/api/items/${pdfBody.item.id}/versions`, { headers: session(owner) })
      ).json()) as { versions: { blobs: { role: string; media_type: string }[] }[] };
      expect(pdfVersions.versions[0]?.blobs[0]?.media_type).toBe("application/pdf");

      // Direct ops.get, ops.getDetails, and ops.read also return canonical media types.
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
      expect((await ops.get(ctx, principal, pdfBody.item.id)).item.kind).toBe("pdf");
      const details = await ops.getDetails(ctx, principal, pdfBody.item.id);
      expect(details.version.blobs[0]?.media_type).toBe("application/pdf");
      const pdfRead = await ops.read(ctx, principal, pdfBody.item.id, pdfBody.version.id, "download");
      expect(pdfRead.read.mediaType).toBe("application/pdf");
      const xlsxRead = await ops.read(ctx, principal, xlsxBody.item.id, xlsxBody.version.id, "download");
      expect(xlsxRead.read.mediaType).toBe(STORED_MEDIA_TYPE.xlsx);

      // /content HTTP Content-Type matches each item's own kind.
      const pdfContent = await hub.app.request(
        `/api/items/${pdfBody.item.id}/versions/${pdfBody.version.id}/content`,
        { headers: session(owner) },
      );
      expect(pdfContent.status).toBe(200);
      expect(pdfContent.headers.get("content-type")).toBe("application/pdf");

      const xlsxContent = await hub.app.request(
        `/api/items/${xlsxBody.item.id}/versions/${xlsxBody.version.id}/content`,
        { headers: session(owner) },
      );
      expect(xlsxContent.status).toBe(200);
      expect(xlsxContent.headers.get("content-type")).toBe(STORED_MEDIA_TYPE.xlsx);

      // Viewer upload through the hub sends each item's own canonical media type to DWS.
      const pdfSession = await hub.app.request(
        `/api/items/${pdfBody.item.id}/versions/current/viewer-session`,
        { method: "POST", headers: session(owner) },
      );
      expect(pdfSession.status).toBe(200);
      const xlsxSession = await hub.app.request(
        `/api/items/${xlsxBody.item.id}/versions/current/viewer-session`,
        { method: "POST", headers: session(owner) },
      );
      expect(xlsxSession.status).toBe(200);
      expect(fake.requests.filter((r) => r.operation === "upload").map((r) => r.contentType)).toEqual([
        "application/pdf",
        STORED_MEDIA_TYPE.xlsx,
      ]);

      // Canonical capabilities role reports application/json even when identical JSON bytes were stored first as HTML.
      await publishHtml(hub, session(owner), "Raw cap JSON", JSON.stringify({ declared: ["state"] }));
      const capRes = await hub.app.request(
        "/api/items",
        json(
          "POST",
          { kind: "html", title: "Stateful app", html: "<p>app</p>", capabilities: ["state"] },
          session(owner),
        ),
      );
      expect(capRes.status).toBe(201);
      const capBody = (await capRes.json()) as {
        version: { blobs: { role: string; media_type: string }[] };
      };
      expect(capBody.version.blobs.find((b) => b.role === "capabilities")?.media_type).toBe(
        "application/json",
      );
    } finally {
      await fake.stop();
    }
  });
});
