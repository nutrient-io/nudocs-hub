// S3BlobStore checks beyond the shared contract: no re-upload, failures that must never read as
// "missing", secrets kept out of messages, the exact object layout, and credential isolation.
// Runs against the docker-compose object store (`pnpm db:up`).
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ListObjectsV2Command } from "@aws-sdk/client-s3";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  BlobNotFoundError,
  type BlobStore,
  BlobStoreError,
  blobKey,
  S3_ENV_VARS,
  S3BlobStore,
  S3ConfigError,
  s3BlobStoreFromEnv,
  s3WorstCasePutMs,
  sha256Hex,
} from "../src/index.js";
import { bytes, freshNamespace, rawS3Client, s3Options, s3Store, TEST_S3 } from "./helpers.js";

const unique = (label: string) => bytes(`${label} ${randomBytes(8).toString("hex")}`);

/** Counts the S3 commands a store sends, by command name. */
function countCommands(store: S3BlobStore): Map<string, number> {
  const counts = new Map<string, number>();
  store.client.middlewareStack.add(
    (next, context) => async (args) => {
      const name = String(context.commandName);
      counts.set(name, (counts.get(name) ?? 0) + 1);
      return next(args);
    },
    { step: "initialize", name: "testCommandCounter" },
  );
  return counts;
}

/** Runs all four operations and returns what each threw (or "resolved: <value>"). */
async function outcomes(store: BlobStore): Promise<Record<string, unknown>> {
  const ns = freshNamespace();
  const data = unique("outcome");
  const ref = { namespace: ns, sha256: sha256Hex(data), size: data.byteLength };
  const out: Record<string, unknown> = {};
  const ops: [string, () => Promise<unknown>][] = [
    ["has", () => store.has(ref)],
    ["get", () => store.get(ref)],
    ["put", () => store.put(ns, data, "text/plain")],
    ["delete", () => store.delete(ref)],
  ];
  for (const [name, op] of ops) {
    try {
      out[name] = `resolved: ${JSON.stringify(await op())}`;
    } catch (err) {
      out[name] = err;
    }
  }
  return out;
}

function expectStoreErrors(out: Record<string, unknown>, secrets: string[]) {
  for (const op of ["has", "get", "put", "delete"]) {
    const err = out[op];
    expect(err, op).toBeInstanceOf(BlobStoreError);
    expect(err, op).not.toBeInstanceOf(BlobNotFoundError);
    const text = `${(err as Error).message} ${(err as Error).stack ?? ""} ${JSON.stringify(err)}`;
    for (const s of secrets) expect(text, `${op} leaks a credential`).not.toContain(s);
  }
}

describe("S3BlobStore", () => {
  it("a second put of the same bytes does not upload again (one PutObject, object unchanged)", async () => {
    const store = await s3Store();
    const counts = countCommands(store);
    const ns = freshNamespace();
    const data = unique("upload once");
    const ref = await store.put(ns, data, "text/plain");
    const first = await store.head(ref);
    await new Promise((r) => setTimeout(r, 1100)); // LastModified has one-second resolution
    await store.put(ns, data, "text/plain");
    const second = await store.head(ref);
    expect(counts.get("PutObjectCommand")).toBe(1);
    expect(second?.etag).toBe(first?.etag);
    expect(second?.lastModified?.getTime()).toBe(first?.lastModified?.getTime());
  });

  it("put replaces an object of the wrong size under the key (a damaged object is repaired)", async () => {
    const store = await s3Store();
    const raw = rawS3Client();
    const data = unique("repair");
    const ref = await store.put(freshNamespace(), data, "text/plain");
    const { PutObjectCommand } = await import("@aws-sdk/client-s3");
    await raw.send(new PutObjectCommand({ Bucket: store.bucket, Key: blobKey(ref), Body: bytes("x") }));
    await store.put(ref.namespace, data, "text/plain");
    expect(await store.get(ref)).toEqual(data);
  });

  it("objects land at exactly blobKey(...) in the bucket", async () => {
    const store = await s3Store();
    const ns = freshNamespace();
    const refs = await Promise.all(
      ["one", "two", "three"].map((s) => store.put(ns, unique(s), "text/plain")),
    );
    const listed = await rawS3Client().send(
      new ListObjectsV2Command({ Bucket: TEST_S3.bucket, Prefix: `${ns}/` }),
    );
    const keys = (listed.Contents ?? []).map((o) => o.Key).sort();
    expect(keys).toEqual(refs.map((r) => blobKey(r)).sort());
    expect(
      keys.every((k) => /^org_[0-9a-f]+\/sha256\/[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{64}$/.test(k ?? "")),
    ).toBe(true);
  });

  it("a wrong secret key makes has, get, put and delete throw, never read as missing, and no message holds a key", async () => {
    await s3Store(); // the store itself is up
    const badSecret = `wrong-secret-${randomBytes(6).toString("hex")}`;
    const store = new S3BlobStore(
      s3Options({
        credentials: { accessKeyId: TEST_S3.credentials.accessKeyId, secretAccessKey: badSecret },
      }),
    );
    const out = await outcomes(store);
    expectStoreErrors(out, [badSecret, TEST_S3.credentials.accessKeyId, TEST_S3.credentials.secretAccessKey]);
    expect((out.has as BlobStoreError).status).toBe(403);
  });

  it("an unknown access key id is refused the same way", async () => {
    await s3Store();
    const keyId = `AKIAUNKNOWN${randomBytes(4).toString("hex").toUpperCase()}`;
    const store = new S3BlobStore(
      s3Options({
        credentials: { accessKeyId: keyId, secretAccessKey: TEST_S3.credentials.secretAccessKey },
      }),
    );
    expectStoreErrors(await outcomes(store), [keyId, TEST_S3.credentials.secretAccessKey]);
  });

  it("a bucket that does not exist makes every operation throw (a HEAD 404 is not taken as 'object missing')", async () => {
    await s3Store();
    // The test key may read this bucket, but it is never created (docker-compose.yml). A HEAD of
    // an object in it answers 404 exactly like a missing object; `has` must tell them apart.
    const store = new S3BlobStore(s3Options({ bucket: "artifact-hub-missing" }));
    const address = { namespace: freshNamespace(), sha256: "a".repeat(64) };
    expect(await store.head(address)).toBeNull(); // the ambiguity, observed
    const out = await outcomes(store);
    expectStoreErrors(out, [TEST_S3.credentials.secretAccessKey]);
    expect(out.has).toMatchObject({ operation: "HeadBucket", status: 404 });
  });

  it("a bucket the key may not use makes every operation throw (403 is never 'missing')", async () => {
    await s3Store();
    const store = new S3BlobStore(s3Options({ bucket: `not-ours-${randomBytes(4).toString("hex")}` }));
    const out = await outcomes(store);
    expectStoreErrors(out, [TEST_S3.credentials.secretAccessKey]);
    expect(out.has).toMatchObject({ status: 403 });
  });

  describe("unreachable or failing endpoints", () => {
    let closedPort = 0;
    let blackHole: TcpServer;
    let blackHolePort = 0;
    let failing: Server;
    let failingPort = 0;
    beforeAll(async () => {
      const probe = createTcpServer();
      await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
      closedPort = (probe.address() as { port: number }).port;
      await new Promise<void>((r) => probe.close(() => r()));
      // Accepts connections and never answers.
      blackHole = createTcpServer(() => {});
      await new Promise<void>((r) => blackHole.listen(0, "127.0.0.1", r));
      blackHolePort = (blackHole.address() as { port: number }).port;
      // Answers every request with a 503.
      failing = createServer((_req, res) => {
        res.writeHead(503, { "Content-Type": "application/xml" });
        res.end("<Error><Code>ServiceUnavailable</Code><Message>try later</Message></Error>");
      });
      await new Promise<void>((r) => failing.listen(0, "127.0.0.1", r));
      failingPort = (failing.address() as { port: number }).port;
    });
    afterAll(async () => {
      blackHole.close();
      failing.closeAllConnections();
      await new Promise<void>((r) => failing.close(() => r()));
    });

    it("connection refused: every operation throws, after a bounded number of attempts", async () => {
      const store = new S3BlobStore(
        s3Options({ endpoint: `http://127.0.0.1:${closedPort}`, maxAttempts: 2 }),
      );
      const started = Date.now();
      expectStoreErrors(await outcomes(store), [TEST_S3.credentials.secretAccessKey]);
      expect(Date.now() - started).toBeLessThan(20_000);
    });

    it("no answer: every operation times out and throws", async () => {
      const store = new S3BlobStore(
        s3Options({
          endpoint: `http://127.0.0.1:${blackHolePort}`,
          maxAttempts: 1,
          metadataTimeoutMs: 300,
          dataTimeoutMs: 300,
        }),
      );
      const out = await outcomes(store);
      expectStoreErrors(out, [TEST_S3.credentials.secretAccessKey]);
      expect((out.has as BlobStoreError).message).toMatch(/timeout|timed out/i);
    });

    it("HTTP 503: every operation throws", async () => {
      const store = new S3BlobStore(
        s3Options({ endpoint: `http://127.0.0.1:${failingPort}`, maxAttempts: 2 }),
      );
      const out = await outcomes(store);
      expectStoreErrors(out, [TEST_S3.credentials.secretAccessKey]);
      expect((out.has as BlobStoreError).status).toBe(503);
    });

    it("a 503 whose body keeps trickling cannot hold a put past s3WorstCasePutMs", async () => {
      // HEAD: 404 at once. PUT: 503 headers at once, then one byte every 20 ms, forever. The
      // SDK's requestTimeout stops at the headers and the socket is never idle.
      const timers = new Set<NodeJS.Timeout>();
      const trickle = createServer((req, res) => {
        req.resume();
        if (req.method === "HEAD") {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(503, { "Content-Type": "application/xml" });
        res.write("<Error><Code>ServiceUnavailable</Code><Message>");
        const t = setInterval(() => res.write("."), 20);
        timers.add(t);
        res.on("close", () => clearInterval(t));
      });
      await new Promise<void>((r) => trickle.listen(0, "127.0.0.1", r));
      const port = (trickle.address() as { port: number }).port;
      try {
        const timeouts = {
          connectTimeoutMs: 100,
          metadataTimeoutMs: 200,
          dataTimeoutMs: 200,
          maxAttempts: 1,
        };
        const budget = s3WorstCasePutMs(timeouts);
        expect(budget).toBe(600);
        const store = new S3BlobStore(s3Options({ endpoint: `http://127.0.0.1:${port}`, ...timeouts }));
        const started = Date.now();
        const outcome = await Promise.race([
          store.put(freshNamespace(), unique("trickle"), "text/plain").then(
            () => "resolved",
            (err: unknown) => err,
          ),
          new Promise((r) => setTimeout(() => r("still pending"), budget * 4)),
        ]);
        expect(outcome).toBeInstanceOf(BlobStoreError);
        expect(Date.now() - started).toBeLessThan(budget * 3);
      } finally {
        for (const t of timers) clearInterval(t);
        trickle.closeAllConnections();
        await new Promise<void>((r) => trickle.close(() => r()));
      }
    });
  });
});

describe("credentials come only from what the caller passes", () => {
  const saved: Record<string, string | undefined> = {};
  const touched = [
    ...S3_ENV_VARS,
    "AWS_PROFILE",
    "AWS_SHARED_CREDENTIALS_FILE",
    "AWS_CONFIG_FILE",
    "AWS_SESSION_TOKEN",
    "AWS_EC2_METADATA_DISABLED",
  ];
  let dir = "";
  beforeAll(async () => {
    for (const k of touched) saved[k] = process.env[k];
    dir = await mkdtemp(join(tmpdir(), "ah-awsfiles-"));
  });
  afterEach(() => {
    for (const k of touched) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** A shared credentials file holding the test store's VALID keys, selected by AWS_PROFILE. */
  async function validCredentialsFile() {
    const credentials = join(dir, "credentials");
    await writeFile(
      credentials,
      `[ah-test]\naws_access_key_id = ${TEST_S3.credentials.accessKeyId}\naws_secret_access_key = ${TEST_S3.credentials.secretAccessKey}\n`,
    );
    const config = join(dir, "config");
    await writeFile(config, "[profile ah-test]\nregion = us-east-1\n");
    process.env.AWS_SHARED_CREDENTIALS_FILE = credentials;
    process.env.AWS_CONFIG_FILE = config;
    process.env.AWS_PROFILE = "ah-test";
  }

  it("an explicitly constructed store works with no AWS_* variables in process.env", async () => {
    await s3Store();
    for (const k of Object.keys(process.env)) if (k.startsWith("AWS_")) delete process.env[k];
    const store = new S3BlobStore(s3Options());
    const ref = await store.put(freshNamespace(), unique("no ambient env"), "text/plain");
    expect(await store.has(ref)).toBe(true);
  });

  it("explicit credentials win over ambient ones: wrong explicit keys are refused although the environment and a credentials file hold valid ones", async () => {
    await s3Store();
    await validCredentialsFile();
    process.env.AWS_ACCESS_KEY_ID = TEST_S3.credentials.accessKeyId;
    process.env.AWS_SECRET_ACCESS_KEY = TEST_S3.credentials.secretAccessKey;
    const store = new S3BlobStore(
      s3Options({ credentials: { accessKeyId: TEST_S3.credentials.accessKeyId, secretAccessKey: "not-it" } }),
    );
    await expect(store.has({ namespace: freshNamespace(), sha256: "a".repeat(64) })).rejects.toMatchObject({
      name: "BlobStoreError",
      status: 403,
    });
  });

  it("the factory refuses missing keys instead of falling back to a shared credentials file", async () => {
    await validCredentialsFile();
    const env = {
      AWS_ENDPOINT_URL_S3: TEST_S3.endpoint,
      AWS_REGION: TEST_S3.region,
      BUCKET_NAME: TEST_S3.bucket,
      AWS_PROFILE: "ah-test",
      AWS_SHARED_CREDENTIALS_FILE: process.env.AWS_SHARED_CREDENTIALS_FILE,
    };
    expect(() => s3BlobStoreFromEnv(env)).toThrow(S3ConfigError);
    expect(() => s3BlobStoreFromEnv(env)).toThrow(/missing AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY$/);
  });

  it("the factory reads exactly the five variables and builds a working store from them", async () => {
    await s3Store();
    const env: Record<string, string> = {
      AWS_ACCESS_KEY_ID: TEST_S3.credentials.accessKeyId,
      AWS_SECRET_ACCESS_KEY: TEST_S3.credentials.secretAccessKey,
      AWS_ENDPOINT_URL_S3: TEST_S3.endpoint,
      AWS_REGION: TEST_S3.region,
      BUCKET_NAME: TEST_S3.bucket,
      AWS_PROFILE: "should-not-be-read",
      AWS_S3_FORCE_PATH_STYLE: "true",
    };
    const read = new Set<string>();
    const watched = new Proxy(env, {
      get(target, key) {
        if (typeof key === "string") read.add(key);
        return target[key as string];
      },
    });
    const store = s3BlobStoreFromEnv(watched);
    expect([...read].sort()).toEqual([...S3_ENV_VARS].sort());
    expect(store.bucket).toBe(TEST_S3.bucket);
    const ref = await store.put(freshNamespace(), unique("from env"), "text/plain");
    expect(await store.has(ref)).toBe(true);
  });

  it("the factory lists every missing name in one error and never a value", () => {
    const err = (() => {
      try {
        s3BlobStoreFromEnv({ AWS_SECRET_ACCESS_KEY: "dummy-secret-value-4f1e", AWS_REGION: "  " });
      } catch (e) {
        return e as S3ConfigError;
      }
      throw new Error("expected a throw");
    })();
    expect(err).toBeInstanceOf(S3ConfigError);
    expect(err.message).toBe(
      "object storage configuration: missing AWS_ACCESS_KEY_ID, AWS_ENDPOINT_URL_S3, AWS_REGION, BUCKET_NAME",
    );
    expect(err.message).not.toContain("dummy-secret-value-4f1e");
    expect(() =>
      s3BlobStoreFromEnv({
        AWS_ACCESS_KEY_ID: "k",
        AWS_SECRET_ACCESS_KEY: "dummy-secret-value-4f1e",
        AWS_ENDPOINT_URL_S3: "not a url dummy-endpoint-77",
        AWS_REGION: "auto",
        BUCKET_NAME: "b",
      }),
    ).toThrow(/^object storage configuration: AWS_ENDPOINT_URL_S3 must be an http\(s\) URL$/);
  });
});
