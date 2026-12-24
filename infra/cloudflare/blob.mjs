import { blobKey, BlobIntegrityError, BlobNotFoundError, sha256Hex, verifyBlob } from "../../packages/core/src/blobstore/types.ts";

export const MAX_BYTES = 4 * 1024 * 1024;

// Only a private binding. Never derive a URL from the bucket, key, or caller.
export class R2BlobStore {
  constructor(bucket) {
    if (!bucket) throw new Error("Missing private bucket");
    this.bucket = bucket;
  }

  async get(ref) {
    const key = blobKey(ref);
    const object = await this.bucket.get(key);
    if (!object) throw new BlobNotFoundError(key);
    if (object.key !== key || object.size !== ref.size || object.size > MAX_BYTES) {
      await object.body.cancel();
      throw new BlobIntegrityError(key, "object metadata mismatch");
    }
    return verifyBlob(ref, new Uint8Array(await object.arrayBuffer()));
  }

  async put(namespace, bytes, mediaType) {
    if (bytes.byteLength > MAX_BYTES) throw new Error("Object too large");
    const ref = { namespace, sha256: sha256Hex(bytes), size: bytes.byteLength };
    const key = blobKey(ref);
    const result = await this.bucket.put(key, bytes, {
      onlyIf: new Headers({ "If-None-Match": "*" }),
      sha256: ref.sha256,
      httpMetadata: { contentType: mediaType },
    });
    // A racing publisher or retry may already own the address. Accept verified bytes only.
    if (!result) await this.get(ref);
    else if (result.key !== key || result.size !== ref.size)
      throw new BlobIntegrityError(key, "unexpected object metadata");
    return { ...ref, key };
  }

  async has(address) {
    return (await this.bucket.head(blobKey(address))) !== null;
  }

  async delete(address) {
    if (!(await this.has(address))) return false;
    await this.bucket.delete(blobKey(address));
    return true;
  }
}
