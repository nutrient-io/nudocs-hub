// Hub Files tab HTTP routes:
// - `GET /api/items/:id/files` (editor+, keyset pagination, zero uploader identity)
// - `GET /api/items/:id/files/:fileId/content` (editor+, GET only, strict attachment + octet-stream
//   + nosniff + no-store + sandbox CSP + same-origin CORP headers, concurrent delete -> 404 with
//   zero allowed audit row)
// - `DELETE /api/items/:id/files/:fileId` (people in person only, editor+, lock-then-rank check on
//   concurrent downgrade, unreferenced blob purge after commit, shared blob preservation)
// - Routes continue working after `files` capability is revoked, undeclared on a new version, or
//   `ARTIFACT_FILES_MAX_FILE_BYTES` is lowered.

import { randomBytes } from "node:crypto";
import { type BlobStore, connect, type DbHandle, MemoryBlobStore } from "@artifact-hub/core";
import {
  BRIDGE_FILE_MEDIA_TYPE_HEADER,
  BRIDGE_FILE_NAME_HEADER,
  BRIDGE_RENDER_HEADER,
} from "@artifact-hub/sandbox";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { contentDispositionForFilename, safeAttachmentFilename } from "../src/filename.js";
import {
  APP_ORIGIN,
  baseEnv,
  devAgent,
  email,
  json,
  session,
  silentLog,
  useTestDatabase,
} from "./helpers.js";

const t = useTestDatabase();

// biome-ignore lint/suspicious/noExplicitAny: answers are JSON read back from the wire
type Json = any;

let hubPool: DbHandle | undefined;

beforeAll(() => {
  hubPool = connect(t.handle.url, { max: 20 });
});

afterAll(async () => {
  await hubPool?.close();
});

const PAGE = "<!doctype html><title>Files</title><p>Hello</p><script>void 0</script>";

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class ControlledBlobStore implements BlobStore {
  readonly inner = new MemoryBlobStore();
  onGet?: () => Promise<void>;

  put(namespace: string, bytes: Uint8Array, mediaType: string) {
    return this.inner.put(namespace, bytes, mediaType);
  }
  async get(ref: Parameters<BlobStore["get"]>[0]) {
    if (this.onGet) await this.onGet();
    return this.inner.get(ref);
  }
  has(address: Parameters<BlobStore["has"]>[0]) {
    return this.inner.has(address);
  }
  delete(address: Parameters<BlobStore["delete"]>[0]) {
    return this.inner.delete(address);
  }
}

function makeHub(env: Record<string, string> = {}, blobs: BlobStore = new MemoryBlobStore()) {
  const config = loadConfig(
    baseEnv({
      ORG_NAME: `org-files-routes-${randomBytes(4).toString("hex")}`,
      BRIDGE_RATE_MAX_CALLS: "100000",
      BRIDGE_WRITE_RATE_MAX_CALLS: "100000",
      ...env,
    }),
  );
  const db = (hubPool as DbHandle).db;
  const app = createApp({ config, db, blobs, log: silentLog });
  return { app, blobs, config, db };
}

const req = (hub: ReturnType<typeof makeHub>, path: string, init: RequestInit = {}) =>
  hub.app.request(new Request(`${APP_ORIGIN}${path}`, init));

async function createFilesItem(hub: ReturnType<typeof makeHub>, owner = email("owner")) {
  const pubRes = await req(
    hub,
    "/api/items",
    json(
      "POST",
      {
        kind: "html",
        title: "Files route item",
        html: PAGE,
        data_class: "working",
        capabilities: ["files"],
      },
      session(owner),
    ),
  );
  expect(pubRes.status).toBe(201);
  const pub = (await pubRes.json()) as { item: { id: string }; version: { id: string } };
  const approveRes = await req(
    hub,
    `/api/items/${pub.item.id}/capabilities`,
    json("PUT", { approve: ["files"] }, session(owner)),
  );
  expect(approveRes.status).toBe(200);
  const renderRes = await req(hub, `/api/items/${pub.item.id}/versions/current/render`, {
    headers: session(owner),
  });
  expect(renderRes.status).toBe(200);
  const render = (await renderRes.json()) as { render_id: string };
  return { owner, itemId: pub.item.id, versionId: pub.version.id, renderId: render.render_id };
}

async function addFileViaBridge(
  hub: ReturnType<typeof makeHub>,
  s: { itemId: string; versionId: string; renderId: string; owner: string },
  opts: { name: string; mediaType?: string; bytes: Uint8Array },
) {
  const headers: Record<string, string> = {
    ...session(s.owner),
    "Content-Type": "application/octet-stream",
    [BRIDGE_RENDER_HEADER]: s.renderId,
    [BRIDGE_FILE_NAME_HEADER]: encodeURIComponent(opts.name),
  };
  if (opts.mediaType) headers[BRIDGE_FILE_MEDIA_TYPE_HEADER] = opts.mediaType;
  const res = await req(hub, `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files`, {
    method: "POST",
    headers,
    body: opts.bytes as RequestInit["body"],
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as Json).result as {
    id: string;
    name: string;
    media_type: string;
    size: number;
    created_at: string;
  };
}

describe("contentDispositionForFilename", () => {
  it("preserves safe extensions, encodes Unicode, and strips header-injection and path characters", () => {
    expect(safeAttachmentFilename("report.csv")).toBe("report.csv");
    expect(contentDispositionForFilename("report.csv")).toBe(
      `attachment; filename="report.csv"; filename*=UTF-8''report.csv`,
    );
    expect(contentDispositionForFilename("résumé 2026.png")).toBe(
      `attachment; filename="r_sum_ 2026.png"; filename*=UTF-8''r%C3%A9sum%C3%A9%202026.png`,
    );
    const hostile = contentDispositionForFilename(`evil"name;\r\nX-Injected: 1/../a\\b.html`);
    expect(hostile).toMatch(/^attachment; filename="[^"\r\n\\;]+"; filename\*=UTF-8''/);
    expect(hostile).not.toMatch(/[\r\n]/);
    expect(hostile).not.toContain("..");
    expect(safeAttachmentFilename("...")).toBe("download");
    expect(safeAttachmentFilename("   ")).toBe("download");
  });
});

describe("Hub Files tab routes: access, headers, zero uploader leakage, and pagination", () => {
  it("allows owner & editor to list/download/delete, refuses viewer/commenter (403), stranger (404), and agent delete (403)", async () => {
    const hub = makeHub();
    const s = await createFilesItem(hub, email("isolde.varnhagen"));
    const editor = email("editor");
    const commenter = email("commenter");
    const viewer = email("viewer");
    const stranger = email("stranger");

    const shareRes = await req(
      hub,
      `/api/items/${s.itemId}/share`,
      json(
        "POST",
        {
          people: [
            { email: editor, role: "editor" },
            { email: commenter, role: "commenter" },
            { email: viewer, role: "viewer" },
          ],
        },
        session(s.owner),
      ),
    );
    expect(shareRes.status).toBe(200);

    const htmlPayload = new TextEncoder().encode("<!doctype html><script>alert(1)</script>");
    const f1 = await addFileViaBridge(hub, s, {
      name: "evil.html",
      mediaType: "text/html",
      bytes: htmlPayload,
    });
    const binPayload = new Uint8Array([0x00, 0x89, 0x50, 0x4e, 0x47, 0xff]);
    const f2 = await addFileViaBridge(hub, s, {
      name: "résumé (final).png",
      mediaType: "image/png",
      bytes: binPayload,
    });
    const f3 = await addFileViaBridge(hub, s, {
      name: "third.txt",
      mediaType: "text/plain",
      bytes: new TextEncoder().encode("three"),
    });

    // Editor lists with pagination: commit order (seq ASC), zero uploader identity.
    const page1Res = await req(hub, `/api/items/${s.itemId}/files?limit=2`, { headers: session(editor) });
    expect(page1Res.status).toBe(200);
    expect(page1Res.headers.get("cache-control")).toBe("no-store");
    const page1Text = await page1Res.text();
    expect(page1Text).not.toContain("isolde");
    expect(page1Text).not.toContain("varnhagen");
    expect(page1Text).not.toContain("created_by");
    expect(page1Text).not.toContain("sha256");
    const page1 = JSON.parse(page1Text) as Json;
    expect(page1.files.map((f: Json) => f.id)).toEqual([f1.id, f2.id]);
    expect(Object.keys(page1.files[0]).sort()).toEqual(["created_at", "id", "media_type", "name", "size"]);
    expect(page1.next_cursor).toBeTruthy();

    const page2Res = await req(
      hub,
      `/api/items/${s.itemId}/files?limit=2&cursor=${encodeURIComponent(page1.next_cursor)}`,
      { headers: session(editor) },
    );
    expect(page2Res.status).toBe(200);
    const page2 = (await page2Res.json()) as Json;
    expect(page2.files.map((f: Json) => f.id)).toEqual([f3.id]);
    expect(page2.next_cursor).toBeNull();

    // Invalid limit / cursor -> 400 invalid
    expect(
      (await req(hub, `/api/items/${s.itemId}/files?limit=0`, { headers: session(editor) })).status,
    ).toBe(400);
    expect(
      (await req(hub, `/api/items/${s.itemId}/files?limit=101`, { headers: session(editor) })).status,
    ).toBe(400);
    expect(
      (await req(hub, `/api/items/${s.itemId}/files?cursor=not-a-cursor`, { headers: session(editor) }))
        .status,
    ).toBe(400);

    // Download HTML file: NEVER served as text/html or inline.
    const dlHtml = await req(hub, `/api/items/${s.itemId}/files/${f1.id}/content`, {
      headers: session(editor),
    });
    expect(dlHtml.status).toBe(200);
    expect(dlHtml.headers.get("content-type")).toBe("application/octet-stream");
    expect(dlHtml.headers.get("content-disposition")).toBe(
      `attachment; filename="evil.html"; filename*=UTF-8''evil.html`,
    );
    expect(dlHtml.headers.get("content-length")).toBe(String(htmlPayload.byteLength));
    expect(dlHtml.headers.get("x-content-type-options")).toBe("nosniff");
    expect(dlHtml.headers.get("cache-control")).toBe("no-store");
    expect(dlHtml.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
    expect(dlHtml.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(new Uint8Array(await dlHtml.arrayBuffer())).toEqual(htmlPayload);

    // Download Unicode filename: attachment header with RFC 5987 encoding + exact bytes.
    const dlBin = await req(hub, `/api/items/${s.itemId}/files/${f2.id}/content`, {
      headers: session(s.owner),
    });
    expect(dlBin.status).toBe(200);
    expect(dlBin.headers.get("content-type")).toBe("application/octet-stream");
    expect(dlBin.headers.get("content-disposition")).toBe(
      `attachment; filename="r_sum_ (final).png"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%28final%29.png`,
    );
    expect(new Uint8Array(await dlBin.arrayBuffer())).toEqual(binPayload);

    // HEAD is refused (405) without writing an allowed audit row.
    const headRes = await req(hub, `/api/items/${s.itemId}/files/${f3.id}/content`, {
      method: "HEAD",
      headers: session(editor),
    });
    expect(headRes.status).toBe(405);
    const f3Reads = await t.handle.sql<{ id: string }[]>`
      SELECT id FROM audit_events
      WHERE item_id = ${s.itemId} AND action = 'artifact_file.read' AND outcome = 'allowed'
        AND detail->>'fileId' = ${f3.id}`;
    expect(f3Reads).toHaveLength(0);

    // Viewer and commenter get 403 on list, download, and delete.
    for (const who of [viewer, commenter]) {
      expect((await req(hub, `/api/items/${s.itemId}/files`, { headers: session(who) })).status, who).toBe(
        403,
      );
      expect(
        (await req(hub, `/api/items/${s.itemId}/files/${f1.id}/content`, { headers: session(who) })).status,
        who,
      ).toBe(403);
      expect(
        (
          await req(hub, `/api/items/${s.itemId}/files/${f1.id}`, {
            method: "DELETE",
            headers: session(who),
          })
        ).status,
        who,
      ).toBe(403);
    }

    // Stranger gets standard 404 on list, download, and delete.
    for (const [method, path] of [
      ["GET", `/api/items/${s.itemId}/files`],
      ["GET", `/api/items/${s.itemId}/files/${f1.id}/content`],
      ["DELETE", `/api/items/${s.itemId}/files/${f1.id}`],
    ] as const) {
      const r = await req(hub, path, { method, headers: session(stranger) });
      expect(r.status, `${method} ${path}`).toBe(404);
      expect(await r.json()).toEqual({ error: { code: "not_found", message: "not found" } });
    }

    // Agent (even with publish scope for the owner!) is refused 403 on DELETE and audited.
    const agentDel = await req(hub, `/api/cli/items/${s.itemId}/files/${f1.id}`, {
      method: "DELETE",
      headers: devAgent(s.owner, ["read", "publish"]),
    });
    expect(agentDel.status).toBe(403);
    expect(((await agentDel.json()) as Json).error.code).toBe("forbidden");
    const agentDenials = await t.handle.sql<{ reason: string | null }[]>`
      SELECT reason FROM audit_events
      WHERE item_id = ${s.itemId} AND action = 'artifact_file.delete' AND outcome = 'denied'`;
    expect(agentDenials.map((r) => r.reason)).toContain("person_only");

    // Editor deletes f1 in person -> 200 { deleted: true }, subsequent download/delete -> 404.
    const delRes = await req(hub, `/api/items/${s.itemId}/files/${f1.id}`, {
      method: "DELETE",
      headers: session(editor),
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: true });
    expect(
      (await req(hub, `/api/items/${s.itemId}/files/${f1.id}/content`, { headers: session(editor) })).status,
    ).toBe(404);
    expect(
      (
        await req(hub, `/api/items/${s.itemId}/files/${f1.id}`, {
          method: "DELETE",
          headers: session(editor),
        })
      ).status,
    ).toBe(404);
  });
});

describe("Hub Files tab routes: revocation independence, lowered limits, and concurrency", () => {
  it("list, download, and delete still work after files is revoked, undeclared on a new version, and limits are lowered", async () => {
    const blobs = new MemoryBlobStore();
    const orgName = `org-files-revoke-${randomBytes(4).toString("hex")}`;
    const hub = makeHub({ ORG_NAME: orgName, ARTIFACT_FILES_MAX_FILE_BYTES: "4096" }, blobs);
    const s = await createFilesItem(hub);
    const payload = new Uint8Array(1500).fill(0x33);
    const f = await addFileViaBridge(hub, s, {
      name: "survives.bin",
      mediaType: "application/octet-stream",
      bytes: payload,
    });

    // Revoke `files` AND publish a new version declaring [].
    expect(
      (
        await req(
          hub,
          `/api/items/${s.itemId}/capabilities`,
          json("PUT", { revoke: ["files"] }, session(s.owner)),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await req(
          hub,
          `/api/items/${s.itemId}/versions`,
          json("POST", { kind: "html", html: PAGE, capabilities: [] }, session(s.owner)),
        )
      ).status,
    ).toBe(201);

    // Query through a hub with ARTIFACT_FILES_MAX_FILE_BYTES lowered to 256 (< 1500).
    const hubSmall = makeHub({ ORG_NAME: orgName, ARTIFACT_FILES_MAX_FILE_BYTES: "256" }, blobs);

    const listRes = await req(hubSmall, `/api/items/${s.itemId}/files`, { headers: session(s.owner) });
    expect(listRes.status).toBe(200);
    expect(((await listRes.json()) as Json).files.map((x: Json) => x.id)).toEqual([f.id]);

    const dlRes = await req(hubSmall, `/api/items/${s.itemId}/files/${f.id}/content`, {
      headers: session(s.owner),
    });
    expect(dlRes.status).toBe(200);
    expect(new Uint8Array(await dlRes.arrayBuffer())).toEqual(payload);

    const delRes = await req(hubSmall, `/api/items/${s.itemId}/files/${f.id}`, {
      method: "DELETE",
      headers: session(s.owner),
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: true });
  });

  it("concurrent file deletion during hub download returns 404 and writes ZERO allowed artifact_file.read audit row", async () => {
    const blobs = new ControlledBlobStore();
    const hub = makeHub({}, blobs);
    const s = await createFilesItem(hub);
    const f = await addFileViaBridge(hub, s, {
      name: "raced.txt",
      mediaType: "text/plain",
      bytes: new TextEncoder().encode("bye"),
    });

    const inGet = deferred();
    const releaseGet = deferred();
    blobs.onGet = async () => {
      inGet.resolve();
      await releaseGet.promise;
    };

    const dlPromise = req(hub, `/api/items/${s.itemId}/files/${f.id}/content`, {
      headers: session(s.owner),
    });
    await inGet.promise;

    const delRes = await req(hub, `/api/items/${s.itemId}/files/${f.id}`, {
      method: "DELETE",
      headers: session(s.owner),
    });
    expect(delRes.status).toBe(200);

    blobs.onGet = undefined;
    releaseGet.resolve();

    const dlRes = await dlPromise;
    expect(dlRes.status).toBe(404);
    expect(await dlRes.json()).toEqual({ error: { code: "not_found", message: "not found" } });

    const allowedReads = await t.handle.sql<{ id: string }[]>`
      SELECT id FROM audit_events
      WHERE item_id = ${s.itemId} AND action = 'artifact_file.read' AND outcome = 'allowed'`;
    expect(allowedReads).toHaveLength(0);
  });

  it("concurrent role downgrade during DELETE (lock-then-rank) refuses with 403 and preserves the file", async () => {
    const hub = makeHub();
    const s = await createFilesItem(hub);
    const editor = email("downgraded-editor");
    expect(
      (
        await req(
          hub,
          `/api/items/${s.itemId}/share`,
          json("POST", { people: [{ email: editor, role: "editor" }] }, session(s.owner)),
        )
      ).status,
    ).toBe(200);

    const f = await addFileViaBridge(hub, s, {
      name: "keep-me.bin",
      bytes: new Uint8Array([1, 2, 3, 4]),
    });

    const [editorRow] = await t.handle.sql<{ id: string }[]>`
      SELECT id FROM users WHERE email = ${editor}`;
    const editorUserId = editorRow?.id as string;

    // Hold the item row lock in a transaction, start editor's DELETE so it blocks on the lock,
    // demote editor to viewer inside the lock-holding tx, then commit.
    const lockHeld = deferred();
    const releaseTx = deferred();
    const demoteTx = t.handle.sql.begin(async (tx) => {
      await tx`SELECT id FROM items WHERE id = ${s.itemId} FOR UPDATE`;
      lockHeld.resolve();
      await releaseTx.promise;
      await tx`
        UPDATE grants SET role = 'viewer'
        WHERE item_id = ${s.itemId} AND principal_type = 'user' AND principal_id = ${editorUserId}`;
    });

    await lockHeld.promise;
    const delPromise = req(hub, `/api/items/${s.itemId}/files/${f.id}`, {
      method: "DELETE",
      headers: session(editor),
    });
    // Give the DELETE request a moment to reach the FOR UPDATE lock on items.
    await new Promise((r) => setTimeout(r, 80));
    releaseTx.resolve();
    await demoteTx;

    const delRes = await delPromise;
    expect(delRes.status).toBe(403);
    expect(((await delRes.json()) as Json).error.code).toBe("forbidden");

    // File must still exist and be downloadable by the owner.
    const stillThere = await req(hub, `/api/items/${s.itemId}/files/${f.id}/content`, {
      headers: session(s.owner),
    });
    expect(stillThere.status).toBe(200);
    expect(new Uint8Array(await stillThere.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
  });
});
