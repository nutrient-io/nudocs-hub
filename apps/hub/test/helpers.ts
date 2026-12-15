import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";
import {
  connect,
  type Db,
  type DbHandle,
  MemoryBlobStore,
  migrateDatabase,
  S3BlobStore,
} from "@artifact-hub/core";
import { exportJWK, generateKeyPair, type JWK, type JWTPayload, SignJWT } from "jose";
import postgres from "postgres";
import { afterAll, beforeAll } from "vitest";
import { createApp, type HubApp } from "../src/app.js";
import { type Config, loadConfig } from "../src/config.js";

/** For tests outside this package (the CLI) that need a hub with small wait bounds. */
export { WaitService } from "../src/waits.js";

// Matches docker-compose.yml; override with TEST_DATABASE_URL. Each test file creates and drops its own database.
const DEFAULT_URL = "postgres://artifact_hub:artifact_hub@127.0.0.1:54329/artifact_hub";

export interface TestDatabase extends DbHandle {
  url: string;
  drop(): Promise<void>;
}

export async function createTestDatabase(): Promise<TestDatabase> {
  const base = new URL(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? DEFAULT_URL);
  const name = `ah_hub_test_${randomBytes(6).toString("hex")}`;
  const admin = postgres(base.toString(), { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(`CREATE DATABASE "${name}"`);
  } catch (err) {
    await admin.end({ timeout: 1 });
    throw new Error(
      `Cannot create a test database. Is Postgres running (pnpm db:up)? ${(err as Error).message}`,
    );
  }
  const url = new URL(base.toString());
  url.pathname = `/${name}`;
  const handle = connect(url.toString(), { max: 5 });
  await migrateDatabase(handle.db);
  return {
    ...handle,
    url: url.toString(),
    async drop() {
      await handle.close();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end({ timeout: 5 });
    },
  };
}

export function useTestDatabase(): { readonly db: Db; readonly handle: TestDatabase } {
  let handle: TestDatabase | undefined;
  beforeAll(async () => {
    handle = await createTestDatabase();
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

export const APP_ORIGIN = "https://hub.example.test";
export const AUD = "test-access-aud-0123456789";
/** A different site from APP_ORIGIN (last two labels hubcontent.test vs example.test). */
export const CONTENT_ORIGIN_TEMPLATE = "https://{label}.hubcontent.test";
/** A tiny built web app: index.html, one asset, a favicon, and two files that must never be served. */
/** The Document Engine the fake DWS's tokens point at (packages/core/test/fake-dws.ts). */
export const FAKE_ENGINE_ORIGIN = "https://de.fake-engine.example.test";
export const WEB_FIXTURE = fileURLToPath(new URL("./fixtures/web", import.meta.url));

export function baseEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    NODE_ENV: "test",
    DATABASE_URL: "postgres://user:dummy@127.0.0.1:54329/unused",
    BLOB_ROOT: "./.data/blobs",
    APP_ORIGIN,
    CONTENT_ORIGIN_TEMPLATE,
    WEB_DIST: WEB_FIXTURE,
    AUTH_MODE: "dev",
    ALLOWED_EMAIL_DOMAINS: "nutrient.io",
    ORG_NAME: `org-${randomBytes(4).toString("hex")}`,
    // Used only when a test sets DWS_API_KEY (required with it); the fake DWS's engine.
    DWS_DOCUMENT_ENGINE_ORIGINS: FAKE_ENGINE_ORIGIN,
    ...overrides,
  };
}

/** The docker-compose object store (dummy credentials, 127.0.0.1 only); see packages/core/test/helpers.ts. */
export const TEST_S3 = {
  endpoint: process.env.TEST_S3_ENDPOINT ?? "http://127.0.0.1:54333",
  region: "us-east-1",
  bucket: process.env.TEST_S3_BUCKET ?? "artifact-hub-test",
  credentials: { accessKeyId: "artifact_hub_test", secretAccessKey: "artifact_hub_test_secret" },
} as const;

/** An S3BlobStore on the test bucket. Fails (never skips) with a clear message when the store is not running. */
export async function s3TestStore(): Promise<S3BlobStore> {
  const store = new S3BlobStore({
    ...TEST_S3,
    credentials: { ...TEST_S3.credentials },
    forcePathStyle: true,
  });
  try {
    await new S3BlobStore({
      ...TEST_S3,
      credentials: { ...TEST_S3.credentials },
      forcePathStyle: true,
      maxAttempts: 1,
      connectTimeoutMs: 2000,
    }).verifyBucket();
  } catch (err) {
    throw new Error(
      `Cannot reach the test object store at ${TEST_S3.endpoint} (bucket ${TEST_S3.bucket}). Is the object store running (pnpm db:up)? (${(err as Error).message})`,
    );
  }
  return store;
}

export const silentLog = { warn: () => {}, error: () => {} };

export interface Hub {
  app: HubApp;
  config: Config;
  blobs: MemoryBlobStore;
}

/** A fresh app in its own organisation (unique ORG_NAME), so tests never share users or items. */
export function makeHub(
  db: Db,
  env: Record<string, string | undefined> = {},
  extra: Partial<Parameters<typeof createApp>[0]> = {},
): Hub {
  const config = loadConfig(baseEnv(env));
  const blobs = new MemoryBlobStore();
  const app = createApp({ config, db, blobs, log: silentLog, ...extra });
  return { app, config, blobs };
}

/** A unique allowed email for one test. */
export const email = (name: string) => `${name}.${randomBytes(3).toString("hex")}@nutrient.io`;

/** Headers for a dev-mode browser session that passes the cross-site checks. */
export function session(userEmail: string, extra: Record<string, string> = {}): Record<string, string> {
  return { "X-Dev-User": userEmail, Origin: APP_ORIGIN, "X-Hub-Request": "1", ...extra };
}

/** Headers for a dev-mode delegated agent (/mcp and /api/cli/* only; ignored in cloudflare-access mode). */
export function devAgent(
  userEmail: string,
  scopes?: readonly string[],
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    "X-Dev-Agent": userEmail,
    ...(scopes ? { "X-Dev-Agent-Scopes": scopes.join(",") } : {}),
    ...extra,
  };
}

/** Resolves a dev-mode CLI agent so its user and agent rows exist, returning its headers and agent_id. */
export async function agentFor(
  hub: Hub,
  ownerEmail: string,
  scopes?: readonly string[],
): Promise<{ headers: Record<string, string>; agent_id: string; email: string }> {
  const headers = devAgent(ownerEmail, scopes);
  const res = await hub.app.request("/api/cli/me", { headers });
  if (res.status !== 200) throw new Error(`dev agent resolve failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { agent: { id: string } };
  return { headers, agent_id: body.agent.id, email: ownerEmail };
}

export function json(method: string, body: unknown, headers: Record<string, string>): RequestInit {
  return { method, headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

export function multipart(
  fields: Record<string, string | Blob>,
  headers: Record<string, string>,
): RequestInit {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  return { method: "POST", headers, body: form };
}

export async function publishHtml(
  hub: Pick<Hub, "app">,
  headers: Record<string, string>,
  title = "Page",
  html = "<h1>hello</h1>",
): Promise<{ item: { id: string; current_version_id: string }; version: { id: string }; url: string }> {
  const path = "X-Dev-Agent" in headers ? "/api/cli/items" : "/api/items";
  const res = await hub.app.request(path, json("POST", { kind: "html", title, html }, headers));
  if (res.status !== 201) throw new Error(`publish failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as never;
}

// ---- Fixtures ----

export const PDF_BYTES = new Uint8Array([
  ...new TextEncoder().encode("%PDF-1.7\n%"),
  0xe2,
  0xe3,
  0xcf,
  0xd3,
  ...new TextEncoder().encode("\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n"),
  0x00,
  0xff,
]);

interface ZipEntry {
  name: string;
  data: Uint8Array;
  /** Override the method / declared sizes to fabricate archives (e.g. a "bomb"). */
  method?: number;
  declaredSize?: number;
}

/** A minimal ZIP writer (stored entries unless overridden), enough to build OOXML-shaped fixtures. */
export function makeZip(entries: ZipEntry[]): Uint8Array {
  const enc = new TextEncoder();
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(enc.encode(e.name));
    const data = Buffer.from(e.data);
    const crc = crc32(data);
    const method = e.method ?? 0;
    const usize = e.declaredSize ?? data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(usize, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(usize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, cd, eocd]));
}

const xml = (s: string) => new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>${s}`);

export const DOCX_BYTES = makeZip([
  { name: "[Content_Types].xml", data: xml("<Types/>") },
  { name: "_rels/.rels", data: xml("<Relationships/>") },
  { name: "word/document.xml", data: xml("<w:document/>") },
]);

export const XLSX_BYTES = makeZip([
  { name: "[Content_Types].xml", data: xml("<Types/>") },
  { name: "_rels/.rels", data: xml("<Relationships/>") },
  { name: "xl/workbook.xml", data: xml("<workbook/>") },
]);

type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];

// ---- A local Cloudflare Access stand-in: serves the JWKS and signs tokens ----

export interface AccessIdP {
  issuer: string;
  /** Number of JWKS requests served. */
  fetches: number;
  kid: string;
  sign(
    claims: JWTPayload & { email?: string },
    opts?: { kid?: string; key?: SigningKey; header?: object },
  ): Promise<string>;
  /** Generates a new key and (optionally) publishes it in the JWKS. */
  addKey(publish: boolean): Promise<{ kid: string; key: SigningKey }>;
  close(): Promise<void>;
}

export async function startAccessIdP(): Promise<AccessIdP> {
  const published: JWK[] = [];
  const keys = new Map<string, SigningKey>();
  const state = { fetches: 0 };
  let server: Server | undefined;

  async function addKey(publish: boolean) {
    const kid = `kid-${randomBytes(4).toString("hex")}`;
    const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
    keys.set(kid, privateKey);
    if (publish) published.push({ ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" });
    return { kid, key: privateKey };
  }

  const first = await addKey(true);
  server = createServer((req, res) => {
    if (req.url === "/cdn-cgi/access/certs") {
      state.fetches++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ keys: published }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const issuer = `http://127.0.0.1:${port}`;

  return {
    issuer,
    get fetches() {
      return state.fetches;
    },
    kid: first.kid,
    async sign(claims, opts = {}) {
      const kid = opts.kid ?? first.kid;
      const key = opts.key ?? keys.get(kid);
      if (!key) throw new Error("no such key");
      const now = Math.floor(Date.now() / 1000);
      return new SignJWT({
        type: "app",
        iss: issuer,
        aud: [AUD],
        iat: now,
        nbf: now - 5,
        exp: now + 3600,
        ...claims,
      })
        .setProtectedHeader({ alg: "RS256", kid, ...(opts.header ?? {}) })
        .sign(key);
    },
    addKey,
    close: () => new Promise<void>((resolve) => server?.close(() => resolve())),
  };
}

export function accessEnv(idp: AccessIdP, overrides: Record<string, string> = {}) {
  return { AUTH_MODE: "cloudflare-access", CF_ACCESS_ISSUER: idp.issuer, CF_ACCESS_AUD: AUD, ...overrides };
}

/** A body stream that counts what the server actually pulls. */
export function countingStream(totalBytes: number, chunkBytes = 64 * 1024) {
  const state = { pulled: 0 };
  const chunk = new Uint8Array(chunkBytes).fill(0x41);
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.pulled >= totalBytes) {
        controller.close();
        return;
      }
      state.pulled += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
  return { stream, state };
}
