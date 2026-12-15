// One driver contract, run against every BlobStore driver (memory, filesystem, S3), plus the
// driver-specific checks. The S3 cases run against the docker-compose object store
// (`pnpm db:up`) and fail, not skip, when it is not running.
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BlobAddress,
  BlobIntegrityError,
  BlobNotFoundError,
  type BlobStore,
  blobKey,
  FsBlobStore,
  MemoryBlobStore,
  type S3BlobStore,
  sha256Hex,
} from "../src/index.js";
import { bytes, freshNamespace, rawS3Client, s3Store, text } from "./helpers.js";

const roots: string[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
});

async function fsStore(): Promise<FsBlobStore> {
  const root = await mkdtemp(join(tmpdir(), "ah-blobstore-"));
  roots.push(root);
  return new FsBlobStore(root);
}

interface Driver {
  make(): Promise<BlobStore>;
  /** Replaces the stored bytes under the address's key outside the driver. */
  corrupt(store: BlobStore, address: BlobAddress, replacement: Uint8Array): Promise<void>;
  /** The stored media type, for drivers that keep one. */
  mediaTypeOf?(store: BlobStore, address: BlobAddress): Promise<string | undefined>;
}

const raw = rawS3Client();

const drivers: [string, Driver][] = [
  [
    "memory",
    {
      make: async () => new MemoryBlobStore(),
      corrupt: async (store, address, replacement) =>
        (store as MemoryBlobStore).overwriteForTest(blobKey(address), replacement),
    },
  ],
  [
    "filesystem",
    {
      make: fsStore,
      corrupt: (store, address, replacement) =>
        writeFile((store as FsBlobStore).pathFor(address), replacement),
    },
  ],
  [
    "s3",
    {
      make: () => s3Store(),
      corrupt: async (store, address, replacement) => {
        await raw.send(
          new PutObjectCommand({
            Bucket: (store as S3BlobStore).bucket,
            Key: blobKey(address),
            Body: replacement,
          }),
        );
      },
      mediaTypeOf: async (store, address) => (await (store as S3BlobStore).head(address))?.contentType,
    },
  ],
];

/** Bytes unique to this test and run (the S3 bucket outlives test runs). */
const unique = (label: string) => bytes(`${label} ${randomBytes(8).toString("hex")}`);

describe.each(drivers)("BlobStore contract (%s)", (_name, driver) => {
  it("round trip: put returns the address and key, has is true, get returns the same bytes", async () => {
    const store = await driver.make();
    const ns = freshNamespace();
    const data = unique("hello blob");
    const sha = sha256Hex(data);
    const ref = await store.put(ns, data, "text/plain");
    expect(ref).toEqual({
      namespace: ns,
      sha256: sha,
      size: data.byteLength,
      key: `${ns}/sha256/${sha.slice(0, 2)}/${sha.slice(2, 4)}/${sha}`,
    });
    expect(await store.has(ref)).toBe(true);
    expect(await store.get(ref)).toEqual(data);
  });

  it("put of identical bytes in one namespace is idempotent", async () => {
    const store = await driver.make();
    const ns = freshNamespace();
    const data = unique("same");
    const a = await store.put(ns, data, "text/plain");
    const b = await store.put(ns, data, "text/plain");
    expect(b).toEqual(a);
    expect(await store.get(b)).toEqual(data);
  });

  it("identical bytes in two namespaces are two separate objects", async () => {
    const store = await driver.make();
    const data = unique("same in two orgs");
    const a = await store.put(freshNamespace(), data, "text/plain");
    const b = await store.put(freshNamespace(), data, "text/plain");
    expect(a.sha256).toBe(b.sha256);
    expect(a.key).not.toBe(b.key);
    expect(await store.delete(a)).toBe(true);
    expect(await store.has(a)).toBe(false);
    expect(await store.has(b)).toBe(true);
    expect(await store.get(b)).toEqual(data);
  });

  it("has is false for bytes never stored", async () => {
    const store = await driver.make();
    expect(await store.has({ namespace: freshNamespace(), sha256: sha256Hex(unique("never")) })).toBe(false);
  });

  it("delete returns true when it removed bytes and false (no error) when there was nothing", async () => {
    const store = await driver.make();
    const ref = await store.put(freshNamespace(), unique("bye"), "text/plain");
    expect(await store.delete(ref)).toBe(true);
    expect(await store.has(ref)).toBe(false);
    expect(await store.delete(ref)).toBe(false);
    await expect(store.get(ref)).rejects.toBeInstanceOf(BlobNotFoundError);
  });

  it("get of bytes never stored throws BlobNotFoundError", async () => {
    const store = await driver.make();
    const data = unique("missing");
    await expect(
      store.get({ namespace: freshNamespace(), sha256: sha256Hex(data), size: data.byteLength }),
    ).rejects.toBeInstanceOf(BlobNotFoundError);
  });

  it("get detects an object whose bytes were replaced out of band (same size: only the digest can tell)", async () => {
    const store = await driver.make();
    const original = bytes(`original content ${randomBytes(4).toString("hex")}`);
    const ref = await store.put(freshNamespace(), original, "text/plain");
    const tampered = new Uint8Array(original);
    tampered[0] = (tampered[0] as number) ^ 0x01;
    await driver.corrupt(store, ref, tampered);
    await expect(store.get(ref)).rejects.toBeInstanceOf(BlobIntegrityError);
    await expect(store.get(ref)).rejects.toThrow(/digest .* != expected/);
  });

  it("get detects an object replaced out of band with bytes of another size", async () => {
    const store = await driver.make();
    const ref = await store.put(freshNamespace(), unique("short"), "text/plain");
    await driver.corrupt(store, ref, unique("a much longer replacement body"));
    await expect(store.get(ref)).rejects.toBeInstanceOf(BlobIntegrityError);
  });

  it("get with the wrong size in the ref throws BlobIntegrityError", async () => {
    const store = await driver.make();
    const ref = await store.put(freshNamespace(), unique("sized"), "text/plain");
    await expect(store.get({ ...ref, size: ref.size + 1 })).rejects.toBeInstanceOf(BlobIntegrityError);
    await expect(store.get({ ...ref, size: ref.size - 1 })).rejects.toBeInstanceOf(BlobIntegrityError);
  });

  it("an empty blob round-trips", async () => {
    const store = await driver.make();
    const ref = await store.put(freshNamespace(), new Uint8Array(0), "application/octet-stream");
    expect(ref.size).toBe(0);
    expect(ref.sha256).toBe(sha256Hex(new Uint8Array(0)));
    expect(await store.has(ref)).toBe(true);
    expect((await store.get(ref)).byteLength).toBe(0);
    expect(await store.delete(ref)).toBe(true);
  });

  it("a multi-megabyte blob round-trips byte-identical", async () => {
    const store = await driver.make();
    const data = new Uint8Array(randomBytes(6 * 1024 * 1024 + 123));
    const ref = await store.put(freshNamespace(), data, "application/octet-stream");
    const back = await store.get(ref);
    expect(back.byteLength).toBe(data.byteLength);
    expect(sha256Hex(back)).toBe(sha256Hex(data));
    expect(await store.delete(ref)).toBe(true);
  });

  it("the media type is not part of the address; drivers that keep it store the first one", async () => {
    const store = await driver.make();
    const ns = freshNamespace();
    const data = unique("typed");
    const a = await store.put(ns, data, "text/html; charset=utf-8");
    const b = await store.put(ns, data, "application/octet-stream");
    expect(b).toEqual(a);
    if (driver.mediaTypeOf) expect(await driver.mediaTypeOf(store, a)).toBe("text/html; charset=utf-8");
  });

  it("rejects keys that are not a lowercase hex sha256 or a valid namespace", async () => {
    const store = await driver.make();
    await expect(store.has({ namespace: "org_x", sha256: "../../etc/passwd" })).rejects.toThrow(
      /not a lowercase hex sha256/,
    );
    await expect(store.has({ namespace: "../x", sha256: "a".repeat(64) })).rejects.toThrow(
      /not a valid blob namespace/,
    );
    await expect(store.get({ namespace: "org_x", sha256: "ABC", size: 1 })).rejects.toThrow(
      /not a lowercase hex sha256/,
    );
  });
});

describe("FsBlobStore", () => {
  it("stores bytes in a content-addressed layout", async () => {
    const store = await fsStore();
    const ns = freshNamespace();
    const ref = await store.put(ns, bytes("layout"), "text/plain");
    const dir = join(store.root, ns, "sha256", ref.sha256.slice(0, 2), ref.sha256.slice(2, 4));
    expect(await readdir(dir)).toEqual([ref.sha256]);
    expect(text(await store.get(ref))).toBe("layout");
  });
});
