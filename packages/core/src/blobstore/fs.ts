import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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

/**
 * Filesystem driver. Layout under `root`:
 *   <namespace>/sha256/ab/cd/<sha256>   the bytes, written once (namespace = organisation id)
 *   tmp/                    staging area; files are renamed into place atomically
 */
export class FsBlobStore implements BlobStore {
  constructor(readonly root: string) {}

  pathFor(address: BlobAddress): string {
    return join(this.root, blobKey(address));
  }

  async put(namespace: string, bytes: Uint8Array, _mediaType: string): Promise<StoredBlob> {
    const sha256 = sha256Hex(bytes);
    const key = blobKey({ namespace, sha256 });
    const ref = { namespace, sha256, size: bytes.byteLength, key };
    const target = join(this.root, key);
    if (await exists(target)) return ref;
    const tmpDir = join(this.root, "tmp");
    await mkdir(tmpDir, { recursive: true });
    await mkdir(dirname(target), { recursive: true });
    const tmp = join(tmpDir, `${sha256}.${randomUUID()}`);
    await writeFile(tmp, bytes, { flag: "wx" });
    await rename(tmp, target);
    return ref;
  }

  async get(ref: BlobRef): Promise<Uint8Array> {
    let bytes: Buffer;
    try {
      bytes = await readFile(this.pathFor(ref));
    } catch (err) {
      if (isNotFound(err)) throw new BlobNotFoundError(blobKey(ref));
      throw err;
    }
    return verifyBlob(ref, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  }

  async has(address: BlobAddress): Promise<boolean> {
    return exists(this.pathFor(address));
  }

  async delete(address: BlobAddress): Promise<boolean> {
    const path = this.pathFor(address);
    if (!(await exists(path))) return false;
    await rm(path, { force: true });
    return true;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err) {
    if (isNotFound(err)) return false;
    throw err;
  }
}

function isNotFound(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "ENOENT";
}
