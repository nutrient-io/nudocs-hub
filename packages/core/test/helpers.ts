import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { S3Client } from "@aws-sdk/client-s3";
import postgres from "postgres";
import { afterAll, beforeAll } from "vitest";
import {
  type CoreDeps,
  connect,
  createOrg,
  createUser,
  type Db,
  type DbHandle,
  FsBlobStore,
  MemoryBlobStore,
  migrateDatabase,
  S3BlobStore,
  type S3BlobStoreOptions,
  type UserPrincipal,
} from "../src/index.js";

/** A stable ID for named SQL fixtures, including rows inserted by old migrations. */
export function legacyFixtureId(label: string): string {
  const prefix = label.split("_", 1)[0];
  const hex = createHash("sha256").update(label).digest("hex").slice(0, 32);
  return `${prefix}_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// Matches docker-compose.yml. Override with TEST_DATABASE_URL (any database on the server;
// the tests create and drop their own).
const DEFAULT_URL = "postgres://artifact_hub:artifact_hub@127.0.0.1:54329/artifact_hub";
// The docker-compose `pgbouncer` service (pool_mode = transaction) in front of that server.
// Override with TEST_PGBOUNCER_URL; only its host, port and credentials are used.
const DEFAULT_PGBOUNCER_URL = "postgres://artifact_hub:artifact_hub@127.0.0.1:54330/artifact_hub";

/** How a test reaches its database: straight to Postgres, or through PgBouncer in transaction mode. */
export type Via = "direct" | "pgbouncer";
export const VIAS: readonly Via[] = ["direct", "pgbouncer"];

export interface TestDatabase extends DbHandle {
  name: string;
  /** How `db` and `sql` reach the database. */
  via: Via;
  /** A URL straight to this database on Postgres (for probes that must see the server). */
  directUrl: string;
  drop(): Promise<void>;
}

/** This database's URL through PgBouncer in transaction mode. */
export function pgbouncerUrl(name: string): string {
  const url = new URL(process.env.TEST_PGBOUNCER_URL ?? DEFAULT_PGBOUNCER_URL);
  url.pathname = `/${name}`;
  return url.toString();
}

/**
 * Creates a fresh database for one test file, migrated with the same function `pnpm db:migrate`
 * uses. With `via: "pgbouncer"` the database is created on Postgres directly, and the handle
 * (and the migration) goes through PgBouncer.
 */
export async function createTestDatabase(
  opts: { migrate?: boolean; via?: Via } = {},
): Promise<TestDatabase & { url: string }> {
  const via = opts.via ?? "direct";
  const base = new URL(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? DEFAULT_URL);
  const name = `ah_test_${randomBytes(6).toString("hex")}`;
  const admin = postgres(base.toString(), { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(`CREATE DATABASE "${name}"`);
  } catch (err) {
    await admin.end({ timeout: 1 });
    throw new Error(
      `Cannot create a test database on ${base.host}. Is Postgres running? Try \`pnpm db:up\`. (${(err as Error).message})`,
    );
  }
  const url = new URL(base.toString());
  url.pathname = `/${name}`;
  const handleUrl = via === "pgbouncer" ? pgbouncerUrl(name) : url.toString();
  const handle = connect(handleUrl, { max: 5 });
  if (via === "pgbouncer") {
    try {
      await handle.sql`SELECT 1`;
    } catch (err) {
      await handle.close();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end({ timeout: 1 });
      throw new Error(
        `Cannot reach the test database through PgBouncer at ${new URL(handleUrl).host}. Is it running? Try \`pnpm db:up\`. (${(err as Error).message})`,
      );
    }
  }
  if (opts.migrate !== false) await migrateDatabase(handle.db);
  return {
    ...handle,
    name,
    via,
    directUrl: url.toString(),
    url: handleUrl,
    async drop() {
      await handle.close();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end({ timeout: 5 });
    },
  };
}

/** Registers a per-file database with Vitest hooks. */
export function useTestDatabase(opts: { via?: Via } = {}): {
  readonly db: Db;
  readonly handle: TestDatabase;
} {
  let handle: TestDatabase | undefined;
  beforeAll(async () => {
    handle = await createTestDatabase({ via: opts.via });
  });
  afterAll(async () => {
    await handle?.drop();
  });
  return {
    get db() {
      if (!handle) throw new Error("test database not ready");
      return handle.db;
    },
    get handle() {
      if (!handle) throw new Error("test database not ready");
      return handle;
    },
  };
}

export function memoryDeps(db: Db): CoreDeps & { blobs: MemoryBlobStore } {
  return { db, blobs: new MemoryBlobStore() };
}

export async function fsDeps(db: Db): Promise<CoreDeps & { blobs: FsBlobStore; cleanup(): Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "ah-blobs-"));
  return { db, blobs: new FsBlobStore(root), cleanup: () => rm(root, { recursive: true, force: true }) };
}

/** A fresh organisation with named users. Every test makes its own, so tests never share state. */
export async function makeOrg<const N extends string>(
  db: Db,
  names: readonly N[],
): Promise<{ orgId: string } & Record<N, UserPrincipal>> {
  const org = await createOrg(db, { name: `org-${randomBytes(3).toString("hex")}` });
  const out: Record<string, unknown> = { orgId: org.id };
  for (const n of names) {
    const u = await createUser(db, { orgId: org.id, email: `${n}@example.test`, displayName: n });
    out[n] = { kind: "user", userId: u.id } satisfies UserPrincipal;
  }
  return out as { orgId: string } & Record<N, UserPrincipal>;
}

export const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
export const text = (b: Uint8Array): string => new TextDecoder().decode(b);

// ---- Object store (docker-compose `objectstore`, SeaweedFS) ----

/** Matches docker-compose.yml: dummy credentials for a store bound to 127.0.0.1. Override the endpoint with TEST_S3_ENDPOINT. */
export const TEST_S3 = {
  endpoint: process.env.TEST_S3_ENDPOINT ?? "http://127.0.0.1:54333",
  region: "us-east-1",
  bucket: process.env.TEST_S3_BUCKET ?? "artifact-hub-test",
  credentials: { accessKeyId: "artifact_hub_test", secretAccessKey: "artifact_hub_test_secret" },
  forcePathStyle: true,
} as const;

export function s3Options(overrides: Partial<S3BlobStoreOptions> = {}): S3BlobStoreOptions {
  return { ...TEST_S3, credentials: { ...TEST_S3.credentials }, ...overrides };
}

let reachable: Promise<void> | undefined;

/** An S3BlobStore on the test bucket. Fails (never skips) with a clear message when the store is not running. */
export async function s3Store(overrides: Partial<S3BlobStoreOptions> = {}): Promise<S3BlobStore> {
  reachable ??= new S3BlobStore(s3Options({ maxAttempts: 1, connectTimeoutMs: 2000 }))
    .verifyBucket()
    .catch((err: Error) => {
      throw new Error(
        `Cannot reach the test object store at ${TEST_S3.endpoint} (bucket ${TEST_S3.bucket}). Is the object store running (pnpm db:up)? (${err.message})`,
      );
    });
  await reachable;
  return new S3BlobStore(s3Options(overrides));
}

/** A raw SDK client on the test store, for out-of-band reads and writes (listing, corrupting). */
export function rawS3Client(): S3Client {
  return new S3Client({
    region: TEST_S3.region,
    endpoint: TEST_S3.endpoint,
    forcePathStyle: true,
    credentials: { ...TEST_S3.credentials },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
}

/** A namespace no other test (or earlier run against the same bucket) uses. */
export const freshNamespace = () => `org_${randomBytes(8).toString("hex")}`;

/**
 * The database, with every statement it runs, inside its transactions too, passed through `hook`
 * first with the statement's text; `run` sends it. For tests that hold back, fail or count one
 * kind of statement (a lease renewal, a count) without a sleep.
 */
export function interceptQueries(
  db: CoreDeps["db"],
  hook: (text: string, run: () => Promise<unknown>) => Promise<unknown>,
): CoreDeps["db"] {
  type Execute = CoreDeps["db"]["execute"];
  const wrap = <T extends { execute: Execute }>(base: T): T => {
    const w = Object.create(base) as T;
    w.execute = ((query: Parameters<Execute>[0]) =>
      hook(JSON.stringify((query as { queryChunks?: unknown }).queryChunks ?? ""), () =>
        base.execute(query),
      )) as unknown as Execute;
    return w;
  };
  const out = wrap(db);
  out.transaction = ((fn: (tx: never) => Promise<unknown>, config?: never) =>
    db.transaction((tx) => fn(wrap(tx) as never), config)) as unknown as CoreDeps["db"]["transaction"];
  return out;
}
