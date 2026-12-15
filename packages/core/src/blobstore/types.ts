import { createHash } from "node:crypto";
import { legacyId, normalizeId } from "../ids.js";

/**
 * Where a blob lives: a namespace (the organisation id) plus the digest of its bytes.
 * Namespacing means two organisations holding identical bytes hold two separate objects,
 * so each tenant can be deleted or encrypted on its own and cross-tenant dedupe cannot
 * reveal that some other tenant holds a given file.
 */
export interface BlobAddress {
  namespace: string;
  /** Lowercase hex SHA-256 of the bytes. */
  sha256: string;
}

export interface BlobRef extends BlobAddress {
  size: number;
}

export interface StoredBlob extends BlobRef {
  /** The driver-independent storage key (see `blobKey`); recorded in blobs.storage_key. */
  key: string;
}

/**
 * Content-addressed, immutable byte storage, namespaced per organisation. Drivers:
 * in-memory, filesystem and S3-compatible (the key is the object key). Within one namespace
 * identical bytes are stored once.
 *
 * `get` MUST verify digest and size and throw `BlobIntegrityError` on mismatch.
 */
export interface BlobStore {
  put(namespace: string, bytes: Uint8Array, mediaType: string): Promise<StoredBlob>;
  get(ref: BlobRef): Promise<Uint8Array>;
  has(address: BlobAddress): Promise<boolean>;
  /** Returns true if bytes were removed. Deleting a missing blob is not an error. */
  delete(address: BlobAddress): Promise<boolean>;
}

export class BlobNotFoundError extends Error {
  constructor(readonly key: string) {
    super(`blob ${key} not found in store`);
    this.name = "BlobNotFoundError";
  }
}

export class BlobIntegrityError extends Error {
  constructor(
    readonly key: string,
    readonly detail: string,
  ) {
    super(`blob ${key} failed integrity check: ${detail}`);
    this.name = "BlobIntegrityError";
  }
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
const NAMESPACE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function assertSha256(sha256: string): void {
  if (!SHA256_HEX.test(sha256)) throw new TypeError(`not a lowercase hex sha256: ${sha256}`);
}

export function assertNamespace(namespace: string): void {
  if (typeof namespace !== "string" || !NAMESPACE.test(namespace)) {
    throw new TypeError(`not a valid blob namespace: ${namespace}`);
  }
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Keep the same physical namespace for an organisation's original and ULID forms. */
export function storageNamespace(namespace: string): string {
  const orgId = normalizeId(namespace, "org");
  return orgId === null ? namespace : legacyId("org", orgId);
}

/** Driver-independent storage key: `<namespace>/sha256/ab/cd/abcd…`. */
export function blobKey(address: BlobAddress): string {
  assertNamespace(address.namespace);
  assertSha256(address.sha256);
  const { namespace, sha256 } = address;
  return `${storageNamespace(namespace)}/sha256/${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}`;
}

export function verifyBlob(ref: BlobRef, bytes: Uint8Array): Uint8Array {
  const key = blobKey(ref);
  if (bytes.byteLength !== ref.size) {
    throw new BlobIntegrityError(key, `size ${bytes.byteLength} != expected ${ref.size}`);
  }
  const actual = sha256Hex(bytes);
  if (actual !== ref.sha256) {
    throw new BlobIntegrityError(key, `digest ${actual} != expected`);
  }
  return bytes;
}
