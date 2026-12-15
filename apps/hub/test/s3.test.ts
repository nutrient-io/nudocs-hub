// The app on the S3 driver against the docker-compose object store (`pnpm db:up`): publish,
// read back byte-identical, delete, and the object is gone from the bucket after the purge.
import { blobKey, type S3BlobStore, sha256Hex } from "@artifact-hub/core";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import {
  baseEnv,
  email,
  multipart,
  PDF_BYTES,
  publishHtml,
  s3TestStore,
  session,
  silentLog,
  useTestDatabase,
} from "./helpers.js";

const t = useTestDatabase();
let store: S3BlobStore;
beforeAll(async () => {
  store = await s3TestStore();
});

function hubOnS3() {
  const config = loadConfig(baseEnv());
  return createApp({ config, db: t.db, blobs: store, log: silentLog });
}

async function storageKeyOf(sha256: string): Promise<{ orgId: string; key: string }> {
  const [row] = await t.handle.sql<{ org_id: string; storage_key: string }[]>`
    SELECT org_id, storage_key FROM blobs WHERE sha256 = ${sha256}`;
  if (!row) throw new Error("no blob row");
  return { orgId: row.org_id, key: row.storage_key };
}

describe("hub on the S3 blob store", () => {
  it("publish, read back byte-identical, delete: the object is gone from the bucket after the purge", async () => {
    const app = hubOnS3();
    const owner = email("owner");
    const html = `<!doctype html><h1>S3 round trip ${Math.random()}</h1>`;
    const pub = await publishHtml({ app }, session(owner), "On S3", html);

    const sha = sha256Hex(new TextEncoder().encode(html));
    const { orgId, key } = await storageKeyOf(sha);
    expect(key).toBe(blobKey({ namespace: orgId, sha256: sha }));
    const head = await store.head({ namespace: orgId, sha256: sha });
    expect(head).toMatchObject({ size: new TextEncoder().encode(html).byteLength });
    expect(head?.contentType).toMatch(/^text\/html/);

    const content = await app.request(`/api/items/${pub.item.id}/versions/${pub.version.id}/content`, {
      headers: session(owner),
    });
    expect(content.status).toBe(200);
    expect(await content.text()).toBe(html);

    const del = await app.request(`/api/items/${pub.item.id}`, { method: "DELETE", headers: session(owner) });
    expect(del.status).toBe(200);
    expect(await store.head({ namespace: orgId, sha256: sha })).toBeNull();
    const [purge] = await t.handle.sql`SELECT completed_at FROM blob_purges WHERE storage_key = ${key}`;
    expect(purge?.completed_at).not.toBeNull();
  });

  it("a binary upload comes back byte-identical", async () => {
    const app = hubOnS3();
    const owner = email("owner");
    const data = new Uint8Array([...PDF_BYTES, ...new TextEncoder().encode(String(Math.random()))]);
    const res = await app.request(
      "/api/items",
      multipart(
        { kind: "pdf", title: "Binary", file: new Blob([data as Uint8Array<ArrayBuffer>]) },
        session(owner),
      ),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { item: { id: string }; version: { id: string } };
    const content = await app.request(`/api/items/${body.item.id}/versions/${body.version.id}/content`, {
      headers: session(owner),
    });
    expect(new Uint8Array(await content.arrayBuffer())).toEqual(data);
    const { orgId } = await storageKeyOf(sha256Hex(data));
    expect((await store.head({ namespace: orgId, sha256: sha256Hex(data) }))?.contentType).toBe(
      "application/pdf",
    );
  });
});
