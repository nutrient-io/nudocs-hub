// The only object-store entry points accepted by the server and the backup helper.
import * as sdk from "@vercel/blob";
import {
  blobKey,
  BlobNotFoundError,
  sha256Hex,
  verifyBlob,
} from "../../packages/core/src/blobstore/types.ts";

const MAX = 4 * 1024 * 1024;
export async function boundedBytes(stream) {
  const chunks = [];
  let size = 0;
  for await (const b of stream) {
    size += b.byteLength;
    if (size > MAX) throw new Error("Blob exceeds the private beta limit");
    chunks.push(b);
  }
  return Buffer.concat(chunks, size);
}

export function parseKey(key) {
  const parts = /^([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})\/sha256\/[a-f0-9]{2}\/[a-f0-9]{2}\/([a-f0-9]{64})$/.exec(
    key,
  );
  if (!parts) throw new Error("Unexpected blob key");
  const address = { namespace: parts[1], sha256: parts[2] };
  if (blobKey(address) !== key) throw new Error("Noncanonical blob key");
  return address;
}

function checkPrivate(obj, key) {
  const u = new URL(obj.url);
  if (
    obj.pathname !== key ||
    u.pathname !== "/" + key ||
    u.protocol !== "https:" ||
    !u.hostname.endsWith(".private.blob.vercel-storage.com")
  )
    throw new Error("Private blob identity mismatch");
}

export class VercelBlobStore {
  constructor(token, api = sdk) {
    if (!token) throw new Error("Private Blob credentials missing");
    this.api = api;
    this.opts = () => ({ token, abortSignal: AbortSignal.timeout(30000) });
  }
  async get(ref) {
    const key = blobKey(ref);
    let result;
    try {
      result = await this.api.get(key, { ...this.opts(), access: "private", useCache: false });
    } catch {
      throw new Error("Private Blob read failed");
    }
    if (!result) throw new BlobNotFoundError(key);
    if (result.statusCode !== 200) throw new Error("Private Blob read was incomplete");
    checkPrivate(result.blob, key);
    return verifyBlob(ref, await boundedBytes(result.stream));
  }
  async put(namespace, bytes, mediaType) {
    if (bytes.byteLength > MAX) throw new Error("Blob exceeds the private beta limit");
    const ref = { namespace, sha256: sha256Hex(bytes), size: bytes.byteLength };
    const key = blobKey(ref);
    const obj = await this.api
      .put(key, bytes, {
        ...this.opts(),
        access: "private",
        contentType: mediaType,
        addRandomSuffix: false,
        allowOverwrite: false,
      })
      .catch(() => null);
    // A retry or parallel publisher can race the immutable put. Only identical verified bytes qualify.
    if (obj) checkPrivate(obj, key);
    else await this.get(ref);
    return { ...ref, key };
  }
  async metadata(key) {
    try {
      const h = await this.api.head(key, this.opts());
      checkPrivate(h, key);
      return h;
    } catch (e) {
      if (e instanceof sdk.BlobNotFoundError) return null;
      throw new Error("Private Blob metadata unavailable");
    }
  }
  async has(address) {
    return (await this.metadata(blobKey(address))) !== null;
  }
  async delete(address, expectedETag) {
    const key = blobKey(address);
    const h = await this.metadata(key);
    if (!h) return false;
    if (expectedETag !== undefined && h.etag !== expectedETag) throw new Error("Blob changed after verification");
    try {
      await this.api.del(key, { ...this.opts(), ifMatch: h.etag });
    } catch {
      throw new Error("Private Blob deletion failed");
    }
    return true;
  }
  async keys() {
    const seen = new Set();
    const keys = [];
    let cursor;
    do {
      const page = await this.api.list({ ...this.opts(), limit: 1000, cursor });
      for (const b of page.blobs) {
        parseKey(b.pathname);
        checkPrivate(b, b.pathname);
        keys.push(b.pathname);
      }
      if (!page.hasMore) break;
      cursor = page.cursor;
      if (!cursor || seen.has(cursor) || seen.size > 1000) throw new Error("Incomplete inventory");
      seen.add(cursor);
    } while (true);
    if (new Set(keys).size !== keys.length) throw new Error("Duplicate object");
    return keys.sort();
  }
}
