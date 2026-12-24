import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { BlobNotFoundError } from "@vercel/blob";
import { VercelBlobStore, boundedBytes, parseKey } from "./blob.mjs";

const data = Buffer.from("Synthetic sample");
const hash = createHash("sha256").update(data).digest("hex");
const key = "example/sha256/" + hash.slice(0, 2) + "/" + hash.slice(2, 4) + "/" + hash;
const ref = { ...parseKey(key), size: data.length };
function fake() {
  const rows = new Map();
  const storageKey = (k) => ({
    pathname: k,
    url: "https://test.private.blob.vercel-storage.com/" + k,
    etag: "version",
    size: rows.get(k)?.length,
  });
  const sdk = {
    async put(k, b, o) {
      assert.equal(o.access, "private");
      assert.equal(o.allowOverwrite, false);
      assert.equal(o.addRandomSuffix, false);
      if (rows.has(k)) throw new Error("duplicate");
      rows.set(k, b);
      return storageKey(k);
    },
    async head(k) {
      if (!rows.has(k)) throw new BlobNotFoundError();
      return storageKey(k);
    },
    async get(k, o) {
      assert.equal(o.access, "private");
      assert.equal(o.useCache, false);
      if (!rows.has(k)) return null;
      return { statusCode: 200, blob: storageKey(k), stream: new Response(rows.get(k)).body };
    },
    async list() {
      return { hasMore: false, blobs: [...rows.keys()].map(storageKey) };
    },
    async del(k, o) {
      assert.equal(o.ifMatch, "version");
      rows.delete(k);
    },
  };
  return { rows, sdk, store: new VercelBlobStore("fixture", sdk) };
}
test("private immutable content-addressed storage verifies reads and duplicate puts", async () => {
  const { store, rows } = fake();
  assert.equal(await store.has(ref), false);
  assert.deepEqual(await store.put("example", data, "application/octet-stream"), { ...ref, key });
  assert.equal(await store.has(ref), true);
  assert.deepEqual(await store.get(ref), data);
  assert.deepEqual(await store.put("example", data, "application/octet-stream"), { ...ref, key });
  assert.deepEqual(await store.keys(), [key]);
  await assert.rejects(() => store.delete(ref, "stale-version"));
  assert.equal(await store.has(ref), true);
  rows.set(key, Buffer.alloc(data.length));
  await assert.rejects(() => store.get(ref));
  await assert.rejects(() => store.put("example", data, "application/octet-stream"));
  assert.equal(await store.delete(ref), true);
  assert.equal(await store.delete(ref), false);
});
test("refuse oversized, malformed, wrong-store and wrong-size objects", async () => {
  const { store, sdk } = fake();
  for (const name of [
    "../bad",
    "/",
    key + "\n",
    key.replace("/sha256/", "/sha256/zz/"),
    "https://example.test",
  ])
    assert.throws(() => parseKey(name));
  await assert.rejects(() => boundedBytes([Buffer.alloc(4194304), Buffer.of(1)]));
  await assert.rejects(() => store.put("example", Buffer.alloc(4194305), "text/plain"));
  await store.put("example", data, "text/plain");
  await assert.rejects(() => store.get({ ...ref, size: 1 }));
  const get = sdk.get;
  sdk.get = async (...args) => {
    const r = await get(...args);
    r.blob.url = "https://test.public.blob.vercel-storage.com/" + key;
    return r;
  };
  await assert.rejects(() => store.get(ref));
});
test("pagination checks repeated cursors", async () => {
  const { store, sdk } = fake();
  sdk.list = async () => ({ blobs: [], hasMore: true, cursor: "same" });
  await assert.rejects(() => store.keys());
});
