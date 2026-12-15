import {
  type BlobAddress,
  BlobNotFoundError,
  type BlobRef,
  type BlobStore,
  blobKey,
  type StoredBlob,
  sha256Hex,
  verifyBlob,
} from "./types.js";

/** In-memory driver for tests and local tooling. Stores private copies of the bytes, keyed by storage key. */
export class MemoryBlobStore implements BlobStore {
  readonly #blobs = new Map<string, Uint8Array>();

  async put(namespace: string, bytes: Uint8Array, _mediaType: string): Promise<StoredBlob> {
    const sha256 = sha256Hex(bytes);
    const key = blobKey({ namespace, sha256 });
    if (!this.#blobs.has(key)) this.#blobs.set(key, new Uint8Array(bytes));
    return { namespace, sha256, size: bytes.byteLength, key };
  }

  async get(ref: BlobRef): Promise<Uint8Array> {
    const key = blobKey(ref);
    const stored = this.#blobs.get(key);
    if (!stored) throw new BlobNotFoundError(key);
    return verifyBlob(ref, new Uint8Array(stored));
  }

  async has(address: BlobAddress): Promise<boolean> {
    return this.#blobs.has(blobKey(address));
  }

  async delete(address: BlobAddress): Promise<boolean> {
    return this.#blobs.delete(blobKey(address));
  }

  /** Number of objects held (test helper). */
  get size(): number {
    return this.#blobs.size;
  }

  /** Replaces the bytes stored under a key, as damage outside the driver would (test helper). */
  overwriteForTest(key: string, bytes: Uint8Array): void {
    this.#blobs.set(key, new Uint8Array(bytes));
  }

  /** Storage keys held (test helper). */
  keys(): string[] {
    return [...this.#blobs.keys()].sort();
  }
}
