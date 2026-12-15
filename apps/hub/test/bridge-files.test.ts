// The `files` capability through the hub's bridge endpoints:
// admission-before-buffering, per-file/count/total-bytes limits, `BRIDGE_MAX_FILE_IN_FLIGHT`
// concurrency cap, streaming slot holding until EOF/cancel/deadline, concurrent delete -> `not_found`
// (zero allowed audit row) vs deleted item -> hub 404, rate limits, deduplicated denials, lowered
// limits still permitting reads, and PgBouncer transaction-mode compatibility.
import { randomBytes } from "node:crypto";
import {
  type BlobStore,
  connect,
  type DbHandle,
  deleteArtifactFile,
  deleteItem,
  MemoryBlobStore,
} from "@artifact-hub/core";
import {
  BRIDGE_FILE_ID_HEADER,
  BRIDGE_FILE_MEDIA_TYPE_HEADER,
  BRIDGE_FILE_NAME_HEADER,
  BRIDGE_FILE_SIZE_HEADER,
  BRIDGE_RENDER_HEADER,
  bridgeErrorBody,
} from "@artifact-hub/sandbox";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { BridgeService } from "../src/bridge.js";
import { loadConfig } from "../src/config.js";
import {
  APP_ORIGIN,
  baseEnv,
  devAgent,
  email,
  json,
  session,
  silentLog,
  useTestDatabase,
} from "./helpers.js";

const t = useTestDatabase();

// biome-ignore lint/suspicious/noExplicitAny: answers are JSON read back from the wire
type Json = any;

let hubPool: DbHandle | undefined;
let poolerPool: DbHandle | undefined;

function poolerUrl(direct: string): string {
  const pooler = new URL(
    process.env.TEST_PGBOUNCER_URL ?? "postgres://artifact_hub:artifact_hub@127.0.0.1:54330/artifact_hub",
  );
  pooler.pathname = new URL(direct).pathname;
  return pooler.toString();
}

beforeAll(async () => {
  hubPool = connect(t.handle.url, { max: 20 });
  poolerPool = connect(poolerUrl(t.handle.url), { max: 4 });
});

afterAll(async () => {
  await hubPool?.close();
  await poolerPool?.close();
});

const PAGE = "<!doctype html><title>Files</title><p>Hello</p><script>void 0</script>";

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A BlobStore wrapper with optional hooks before `put` and `get` settle (for concurrency/race tests). */
class ControlledBlobStore implements BlobStore {
  readonly inner = new MemoryBlobStore();
  onPut?: () => Promise<void>;
  onGet?: () => Promise<void>;

  async put(namespace: string, bytes: Uint8Array, mediaType: string) {
    if (this.onPut) await this.onPut();
    return this.inner.put(namespace, bytes, mediaType);
  }
  async get(ref: Parameters<BlobStore["get"]>[0]) {
    if (this.onGet) await this.onGet();
    return this.inner.get(ref);
  }
  has(address: Parameters<BlobStore["has"]>[0]) {
    return this.inner.has(address);
  }
  delete(address: Parameters<BlobStore["delete"]>[0]) {
    return this.inner.delete(address);
  }
}

function filesHub(
  env: Record<string, string> = {},
  opts: { db?: DbHandle["db"]; blobs?: BlobStore; now?: () => number } = {},
) {
  const config = loadConfig(
    baseEnv({
      ORG_NAME: `org-files-${randomBytes(4).toString("hex")}`,
      BRIDGE_RATE_MAX_CALLS: "100000",
      BRIDGE_WRITE_RATE_MAX_CALLS: "100000",
      ...env,
    }),
  );
  const bridge = new BridgeService(config, opts.now ? { now: opts.now } : {});
  const blobs = opts.blobs ?? new MemoryBlobStore();
  const db = opts.db ?? (hubPool as DbHandle).db;
  const app = createApp({ config, db, blobs, log: silentLog, bridge });
  return { app, bridge, blobs, config, db };
}

const req = (hub: ReturnType<typeof filesHub>, path: string, init: RequestInit = {}) =>
  hub.app.request(new Request(`${APP_ORIGIN}${path}`, init));

const jsonCallBody = (method: string, params: Record<string, unknown> = {}) =>
  JSON.stringify({ hub: "call", v: 2, id: randomBytes(8).toString("hex"), method, params });

function watchedBody(size: number, chunk = 256) {
  const state = { pulled: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (state.pulled >= size) {
          controller.close();
          return;
        }
        const n = Math.min(chunk, size - state.pulled);
        state.pulled += n;
        controller.enqueue(new Uint8Array(n).fill(0x41));
      },
      cancel() {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, state };
}

async function setupItem(
  hub: ReturnType<typeof filesHub>,
  opts: {
    owner?: string;
    capabilities?: string[];
    approve?: string[];
    dataClass?: "working" | "confidential" | "customer";
    interactive?: boolean;
  } = {},
) {
  const owner = opts.owner ?? email("files-owner");
  const capabilities = opts.capabilities ?? ["files"];
  const pubRes = await req(
    hub,
    "/api/items",
    json(
      "POST",
      {
        kind: "html",
        title: "Files item",
        html: PAGE,
        data_class: opts.dataClass ?? "working",
        capabilities,
      },
      session(owner),
    ),
  );
  expect(pubRes.status, await pubRes.clone().text()).toBe(201);
  const pub = (await pubRes.json()) as { item: { id: string }; version: { id: string } };
  if (opts.interactive) {
    const modeRes = await req(
      hub,
      `/api/items/${pub.item.id}/render-mode`,
      json("PUT", { interactive: true }, session(owner)),
    );
    expect(modeRes.status).toBe(200);
  }
  const toApprove = opts.approve ?? (capabilities.includes("files") && !opts.dataClass ? ["files"] : []);
  if (toApprove.length > 0) {
    const appRes = await req(
      hub,
      `/api/items/${pub.item.id}/capabilities`,
      json("PUT", { approve: toApprove }, session(owner)),
    );
    expect(appRes.status, await appRes.clone().text()).toBe(200);
  }
  const renderRes = await req(hub, `/api/items/${pub.item.id}/versions/current/render`, {
    headers: session(owner),
  });
  expect(renderRes.status).toBe(200);
  const render = (await renderRes.json()) as { render_id: string; capabilities: string[] };
  return { owner, itemId: pub.item.id, versionId: pub.version.id, renderId: render.render_id, render };
}

function addFileRequest(
  renderId: string,
  who: string,
  opts: {
    name?: string | null;
    mediaType?: string | null;
    contentType?: string;
    contentLength?: string | null;
    body: RequestInit["body"];
  },
): RequestInit {
  const headers: Record<string, string> = {
    ...session(who),
    "Content-Type": opts.contentType ?? "application/octet-stream",
    [BRIDGE_RENDER_HEADER]: renderId,
  };
  if (opts.name !== null) headers[BRIDGE_FILE_NAME_HEADER] = encodeURIComponent(opts.name ?? "doc.bin");
  if (opts.mediaType !== undefined && opts.mediaType !== null) {
    headers[BRIDGE_FILE_MEDIA_TYPE_HEADER] = opts.mediaType;
  }
  if (opts.contentLength !== undefined && opts.contentLength !== null) {
    headers["Content-Length"] = opts.contentLength;
  }
  const init: RequestInit & { duplex?: "half" } = { method: "POST", headers, body: opts.body };
  if (opts.body instanceof ReadableStream) init.duplex = "half";
  return init;
}

describe("bridge files: config, round-trip, pagination, headers, and lowered limits", () => {
  it("exposes max_artifact_file_bytes in /api/config and round-trips files.add, files.list, files.get", async () => {
    const hub = filesHub({ ARTIFACT_FILES_MAX_FILE_BYTES: "4096" });
    const s = await setupItem(hub);

    const cfgRes = await req(hub, "/api/config", { headers: session(s.owner) });
    expect(cfgRes.status).toBe(200);
    expect(((await cfgRes.json()) as Json).limits.max_artifact_file_bytes).toBe(4096);

    // Binary file with Unicode name and explicit media type
    const bin = new Uint8Array([0x00, 0xff, 0x10, 0x89, 0x50, 0x4e, 0x47]);
    const add1 = await req(
      hub,
      `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files`,
      addFileRequest(s.renderId, s.owner, {
        name: "résumé 2026.png",
        mediaType: "image/png",
        body: bin,
      }),
    );
    expect(add1.status).toBe(200);
    const body1 = (await add1.json()) as Json;
    expect(body1.ok).toBe(true);
    expect(Object.keys(body1.result).sort()).toEqual(["created_at", "id", "media_type", "name", "size"]);
    expect(body1.result).toMatchObject({
      name: "résumé 2026.png",
      media_type: "image/png",
      size: bin.byteLength,
    });
    expect(body1.result.id).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);

    // Empty file with omitted media type -> defaults to application/octet-stream
    const add2 = await req(
      hub,
      `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files`,
      addFileRequest(s.renderId, s.owner, {
        name: "empty.dat",
        body: new Uint8Array(0),
      }),
    );
    expect(add2.status).toBe(200);
    const body2 = (await add2.json()) as Json;
    expect(body2.result).toMatchObject({
      name: "empty.dat",
      media_type: "application/octet-stream",
      size: 0,
    });

    // files.list keyset pagination over JSON /bridge
    const list1Res = await req(hub, `/api/items/${s.itemId}/versions/${s.versionId}/bridge`, {
      method: "POST",
      headers: {
        ...session(s.owner),
        "Content-Type": "application/json",
        [BRIDGE_RENDER_HEADER]: s.renderId,
      },
      body: jsonCallBody("files.list", { limit: 1 }),
    });
    expect(list1Res.status).toBe(200);
    const list1 = (await list1Res.json()) as Json;
    expect(list1.ok).toBe(true);
    expect(list1.result.files).toHaveLength(1);
    expect(list1.result.files[0].id).toBe(body1.result.id);
    expect(list1.result.next_cursor).toBeTruthy();

    const list2Res = await req(hub, `/api/items/${s.itemId}/versions/${s.versionId}/bridge`, {
      method: "POST",
      headers: {
        ...session(s.owner),
        "Content-Type": "application/json",
        [BRIDGE_RENDER_HEADER]: s.renderId,
      },
      body: jsonCallBody("files.list", { cursor: list1.result.next_cursor, limit: 10 }),
    });
    expect(list2Res.status).toBe(200);
    const list2 = (await list2Res.json()) as Json;
    expect(list2.result.files.map((f: Json) => f.id)).toEqual([body2.result.id]);
    expect(list2.result.next_cursor).toBeNull();

    // files.get returns exact bytes and strict security/metadata headers
    const get1 = await req(
      hub,
      `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files/${body1.result.id}`,
      { headers: { ...session(s.owner), [BRIDGE_RENDER_HEADER]: s.renderId } },
    );
    expect(get1.status).toBe(200);
    expect(get1.headers.get("content-type")).toBe("application/octet-stream");
    expect(get1.headers.get("content-length")).toBe(String(bin.byteLength));
    expect(get1.headers.get("cache-control")).toBe("no-store");
    expect(get1.headers.get("x-content-type-options")).toBe("nosniff");
    expect(get1.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
    expect(get1.headers.get(BRIDGE_FILE_ID_HEADER)).toBe(body1.result.id);
    expect(decodeURIComponent(get1.headers.get(BRIDGE_FILE_NAME_HEADER) ?? "")).toBe("résumé 2026.png");
    expect(get1.headers.get(BRIDGE_FILE_MEDIA_TYPE_HEADER)).toBe("image/png");
    expect(get1.headers.get(BRIDGE_FILE_SIZE_HEADER)).toBe(String(bin.byteLength));
    expect(new Uint8Array(await get1.arrayBuffer())).toEqual(bin);

    // HEAD is refused (405) and writes no audit row
    const headRes = await req(
      hub,
      `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files/${body1.result.id}`,
      { method: "HEAD", headers: { ...session(s.owner), [BRIDGE_RENDER_HEADER]: s.renderId } },
    );
    expect(headRes.status).toBe(405);

    // files.add, files.get, files.delete sent directly to JSON /bridge are refused with unknown_method
    for (const m of ["files.add", "files.get", "files.delete"]) {
      const direct = await req(hub, `/api/items/${s.itemId}/versions/${s.versionId}/bridge`, {
        method: "POST",
        headers: {
          ...session(s.owner),
          "Content-Type": "application/json",
          [BRIDGE_RENDER_HEADER]: s.renderId,
        },
        body: jsonCallBody(m, {}),
      });
      expect(direct.status, m).toBe(400);
      expect(await direct.json()).toEqual({ ok: false, error: bridgeErrorBody("unknown_method") });
    }
  });

  it("lowering ARTIFACT_FILES_MAX_FILE_BYTES later rejects new large uploads but still allows reading existing files", async () => {
    const blobs = new MemoryBlobStore();
    const orgName = `org-lower-${randomBytes(4).toString("hex")}`;
    const hubLarge = filesHub({ ORG_NAME: orgName, ARTIFACT_FILES_MAX_FILE_BYTES: "4096" }, { blobs });
    const s = await setupItem(hubLarge);
    const payload = new Uint8Array(2048).fill(0x5a);
    const added = await req(
      hubLarge,
      `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files`,
      addFileRequest(s.renderId, s.owner, { name: "kept.bin", body: payload }),
    );
    expect(added.status).toBe(200);
    const fileId = ((await added.json()) as Json).result.id as string;

    const hubSmall = filesHub({ ORG_NAME: orgName, ARTIFACT_FILES_MAX_FILE_BYTES: "512" }, { blobs });
    const tooBig = await req(
      hubSmall,
      `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files`,
      addFileRequest(s.renderId, s.owner, { name: "new.bin", body: payload }),
    );
    expect(tooBig.status).toBe(413);
    expect(await tooBig.json()).toEqual({ ok: false, error: bridgeErrorBody("too_large") });

    const fetched = await req(
      hubSmall,
      `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files/${fileId}`,
      { headers: { ...session(s.owner), [BRIDGE_RENDER_HEADER]: s.renderId } },
    );
    expect(fetched.status).toBe(200);
    expect(new Uint8Array(await fetched.arrayBuffer())).toEqual(payload);
  });
});

describe("bridge files: admission BEFORE buffering request body", () => {
  it("refuses not_declared, not_approved, not_effective, oversize Content-Length, and count/bytes limits without pulling a single byte", async () => {
    const hub = filesHub({
      ARTIFACT_FILES_MAX_FILE_BYTES: "1024",
      ARTIFACT_FILES_MAX_FILES: "1",
      ARTIFACT_FILES_MAX_TOTAL_BYTES: "1200",
    });

    const notDeclared = await setupItem(hub, { capabilities: [] });
    const b1 = watchedBody(512);
    const r1 = await req(
      hub,
      `/api/items/${notDeclared.itemId}/versions/${notDeclared.versionId}/bridge/files`,
      addFileRequest(notDeclared.renderId, notDeclared.owner, {
        name: "a.bin",
        contentLength: "512",
        body: b1.stream,
      }),
    );
    expect(r1.status).toBe(403);
    expect(await r1.json()).toEqual({ ok: false, error: bridgeErrorBody("not_declared", "files") });
    expect(b1.state.pulled).toBe(0);

    const notApproved = await setupItem(hub, { capabilities: ["files"], approve: [] });
    const b2 = watchedBody(512);
    const r2 = await req(
      hub,
      `/api/items/${notApproved.itemId}/versions/${notApproved.versionId}/bridge/files`,
      addFileRequest(notApproved.renderId, notApproved.owner, {
        name: "a.bin",
        contentLength: "512",
        body: b2.stream,
      }),
    );
    expect(r2.status).toBe(403);
    expect(await r2.json()).toEqual({ ok: false, error: bridgeErrorBody("not_approved", "files") });
    expect(b2.state.pulled).toBe(0);

    const notEffective = await setupItem(hub, {
      capabilities: ["files"],
      approve: [],
      dataClass: "confidential",
      interactive: true,
    });
    const b3 = watchedBody(512);
    const r3 = await req(
      hub,
      `/api/items/${notEffective.itemId}/versions/${notEffective.versionId}/bridge/files`,
      addFileRequest(notEffective.renderId, notEffective.owner, {
        name: "a.bin",
        contentLength: "512",
        body: b3.stream,
      }),
    );
    expect(r3.status).toBe(403);
    expect(await r3.json()).toEqual({ ok: false, error: bridgeErrorBody("not_effective", "files") });
    expect(b3.state.pulled).toBe(0);

    // Approved item: oversized Content-Length refused before buffering
    const s = await setupItem(hub);
    const b4 = watchedBody(2048);
    const r4 = await req(
      hub,
      `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files`,
      addFileRequest(s.renderId, s.owner, {
        name: "big.bin",
        contentLength: "2048",
        body: b4.stream,
      }),
    );
    expect(r4.status).toBe(413);
    expect(await r4.json()).toEqual({ ok: false, error: bridgeErrorBody("too_large") });
    expect(b4.state.pulled).toBe(0);

    // Streamed oversize WITHOUT Content-Length cancels cleanly at limit -> 413 too_large
    const b5 = watchedBody(4096, 256);
    const r5 = await req(
      hub,
      `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files`,
      addFileRequest(s.renderId, s.owner, {
        name: "streamed.bin",
        body: b5.stream,
      }),
    );
    expect(r5.status).toBe(413);
    expect(await r5.json()).toEqual({ ok: false, error: bridgeErrorBody("too_large") });
    expect(b5.state.pulled).toBeLessThanOrEqual(1024 + 256);
    expect(b5.state.cancelled).toBe(true);

    // Fill maxFiles = 1 with 900 bytes
    const okAdd = await req(
      hub,
      `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files`,
      addFileRequest(s.renderId, s.owner, {
        name: "first.bin",
        body: new Uint8Array(900),
      }),
    );
    expect(okAdd.status).toBe(200);

    // Next upload hits maxFiles = 1 BEFORE reading body
    const b6 = watchedBody(100);
    const r6 = await req(
      hub,
      `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files`,
      addFileRequest(s.renderId, s.owner, {
        name: "second.bin",
        contentLength: "100",
        body: b6.stream,
      }),
    );
    expect(r6.status).toBe(409);
    expect(await r6.json()).toEqual({ ok: false, error: bridgeErrorBody("limit_reached", "files") });
    expect(b6.state.pulled).toBe(0);

    // Total bytes limit refused BEFORE reading body on an item with maxFiles > 1
    const hubBytes = filesHub({
      ARTIFACT_FILES_MAX_FILE_BYTES: "1024",
      ARTIFACT_FILES_MAX_FILES: "10",
      ARTIFACT_FILES_MAX_TOTAL_BYTES: "1000",
    });
    const sb = await setupItem(hubBytes);
    expect(
      (
        await req(
          hubBytes,
          `/api/items/${sb.itemId}/versions/${sb.versionId}/bridge/files`,
          addFileRequest(sb.renderId, sb.owner, {
            name: "fill.bin",
            body: new Uint8Array(800),
          }),
        )
      ).status,
    ).toBe(200);
    const b7 = watchedBody(300);
    const r7 = await req(
      hubBytes,
      `/api/items/${sb.itemId}/versions/${sb.versionId}/bridge/files`,
      addFileRequest(sb.renderId, sb.owner, {
        name: "overflow.bin",
        contentLength: "300",
        body: b7.stream,
      }),
    );
    expect(r7.status).toBe(409);
    expect(await r7.json()).toEqual({ ok: false, error: bridgeErrorBody("limit_reached", "file_bytes") });
    expect(b7.state.pulled).toBe(0);

    // Agent refused with 403 before reading body
    const b8 = watchedBody(64);
    const r8 = await req(hub, `/api/cli/items/${s.itemId}/versions/${s.versionId}/bridge/files`, {
      method: "POST",
      headers: {
        ...devAgent(s.owner, ["read", "publish"]),
        "Content-Type": "application/octet-stream",
        [BRIDGE_RENDER_HEADER]: s.renderId,
        [BRIDGE_FILE_NAME_HEADER]: "a.bin",
      },
      body: b8.stream,
      duplex: "half",
    } as RequestInit);
    expect(r8.status).toBe(403);
    expect(b8.state.pulled).toBe(0);

    // Deduplicated denied bridge.call audit row for repeated not_approved calls on one render
    const r2Again = await req(
      hub,
      `/api/items/${notApproved.itemId}/versions/${notApproved.versionId}/bridge/files`,
      addFileRequest(notApproved.renderId, notApproved.owner, {
        name: "a.bin",
        body: new Uint8Array(1),
      }),
    );
    expect(r2Again.status).toBe(403);
    const denials = await t.handle.sql<{ id: string }[]>`
      SELECT id FROM audit_events
      WHERE item_id = ${notApproved.itemId} AND action = 'bridge.call' AND outcome = 'denied'`;
    expect(denials).toHaveLength(1);
  });
});

describe("bridge files: concurrency caps, streaming slot holding, and deadlines", () => {
  it("enforces BRIDGE_MAX_FILE_IN_FLIGHT (503 busy) and holds the slot until slow reader drains or cancels", async () => {
    const blobs = new ControlledBlobStore();
    const hub = filesHub({ BRIDGE_MAX_FILE_IN_FLIGHT: "1" }, { blobs });
    const s = await setupItem(hub);

    // Store a multi-chunk file (150 KiB > 64 KiB stream chunk)
    const big = new Uint8Array(150 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = i & 0xff;
    const added = await req(
      hub,
      `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files`,
      addFileRequest(s.renderId, s.owner, { name: "stream.bin", body: big }),
    );
    expect(added.status).toBe(200);
    const fileId = ((await added.json()) as Json).result.id as string;

    // Start files.get; do NOT drain body yet -> slot MUST remain held!
    const res1 = await req(hub, `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files/${fileId}`, {
      headers: { ...session(s.owner), [BRIDGE_RENDER_HEADER]: s.renderId },
    });
    expect(res1.status).toBe(200);
    expect(hub.bridge.fileAdmission.inFlight).toBe(1);
    expect(hub.bridge.admission.inFlight).toBe(1);

    // Concurrent files.get and files.add are refused with 503 busy + Retry-After: 1
    const busyGet = await req(hub, `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files/${fileId}`, {
      headers: { ...session(s.owner), [BRIDGE_RENDER_HEADER]: s.renderId },
    });
    expect(busyGet.status).toBe(503);
    expect(busyGet.headers.get("retry-after")).toBe("1");
    expect(((await busyGet.json()) as Json).error.code).toBe("busy");

    const busyAdd = await req(
      hub,
      `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files`,
      addFileRequest(s.renderId, s.owner, { name: "x.bin", body: new Uint8Array(4) }),
    );
    expect(busyAdd.status).toBe(503);

    // Read only first chunk -> slot STILL held!
    const reader = (res1.body as ReadableStream<Uint8Array>).getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(hub.bridge.fileAdmission.inFlight).toBe(1);

    // Drain remaining chunks -> slot released!
    const chunks: Uint8Array[] = [first.value as Uint8Array];
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value);
    }
    expect(Buffer.concat(chunks)).toEqual(Buffer.from(big));
    expect(hub.bridge.fileAdmission.inFlight).toBe(0);
    expect(hub.bridge.admission.inFlight).toBe(0);

    // Cancel mid-stream -> slot also released immediately!
    const res2 = await req(hub, `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files/${fileId}`, {
      headers: { ...session(s.owner), [BRIDGE_RENDER_HEADER]: s.renderId },
    });
    expect(hub.bridge.fileAdmission.inFlight).toBe(1);
    await res2.body?.cancel();
    expect(hub.bridge.fileAdmission.inFlight).toBe(0);
    expect(hub.bridge.admission.inFlight).toBe(0);
  });

  it("answers 503 deadline_exceeded when BlobStore.get stalls past deadline, and releases slot once settled", async () => {
    const blobs = new ControlledBlobStore();
    const hub = filesHub({ BRIDGE_MAX_FILE_IN_FLIGHT: "1", BRIDGE_CALL_DEADLINE_SECONDS: "1" }, { blobs });
    const s = await setupItem(hub);
    const added = await req(
      hub,
      `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files`,
      addFileRequest(s.renderId, s.owner, {
        name: "slow.bin",
        body: new Uint8Array(32),
      }),
    );
    const fileId = ((await added.json()) as Json).result.id as string;

    const entered = deferred();
    const release = deferred();
    blobs.onGet = async () => {
      entered.resolve();
      await release.promise;
    };

    const reqPromise = req(hub, `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files/${fileId}`, {
      headers: { ...session(s.owner), [BRIDGE_RENDER_HEADER]: s.renderId },
    });
    await entered.promise;
    expect(hub.bridge.fileAdmission.inFlight).toBe(1);

    const res = await reqPromise;
    expect(res.status).toBe(503);
    expect(((await res.json()) as Json).error.code).toBe("deadline_exceeded");

    // Once the stalled BlobStore.get finishes, the slot is returned cleanly.
    blobs.onGet = undefined;
    release.resolve();
    await new Promise((r) => setTimeout(r, 20));
    expect(hub.bridge.fileAdmission.inFlight).toBe(0);
    expect(hub.bridge.admission.inFlight).toBe(0);
  });

  it("aborts a slow reader when the deadline passes and releases the file-transfer slot", async () => {
    const hub = filesHub({ BRIDGE_MAX_FILE_IN_FLIGHT: "1", BRIDGE_CALL_DEADLINE_SECONDS: "1" });
    const s = await setupItem(hub);
    const added = await req(
      hub,
      `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files`,
      addFileRequest(s.renderId, s.owner, {
        name: "stalled-reader.bin",
        body: new Uint8Array(128 * 1024),
      }),
    );
    const fileId = ((await added.json()) as Json).result.id as string;

    const res = await req(hub, `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files/${fileId}`, {
      headers: { ...session(s.owner), [BRIDGE_RENDER_HEADER]: s.renderId },
    });
    expect(res.status).toBe(200);
    expect(hub.bridge.fileAdmission.inFlight).toBe(1);

    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    await reader.read(); // read 1st chunk, then stall past 1s deadline
    await new Promise((r) => setTimeout(r, 1150));
    expect(hub.bridge.fileAdmission.inFlight).toBe(0);
    expect(hub.bridge.admission.inFlight).toBe(0);
    await expect(reader.read()).rejects.toThrow();
  });
});

describe("bridge files: concurrent deletion, deleted item, rate limits, and PgBouncer", () => {
  it("concurrent deleteArtifactFile during files.get returns 404 not_found with ZERO allowed audit row; deleted item returns hub 404", async () => {
    const blobs = new ControlledBlobStore();
    const hub = filesHub({}, { blobs });
    const s = await setupItem(hub);
    const added = await req(
      hub,
      `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files`,
      addFileRequest(s.renderId, s.owner, {
        name: "race.txt",
        body: new TextEncoder().encode("hi"),
      }),
    );
    const fileId = ((await added.json()) as Json).result.id as string;

    const [ownerRow] = await t.handle.sql<{ id: string; org_id: string }[]>`
      SELECT id, org_id FROM users WHERE email = ${s.owner}`;
    const ownerPrincipal = { kind: "user" as const, userId: ownerRow?.id as string };

    // Pause files.get inside BlobStore.get, delete the file, then resume!
    const inGet = deferred();
    const resumeGet = deferred();
    blobs.onGet = async () => {
      inGet.resolve();
      await resumeGet.promise;
    };

    const getPromise = req(hub, `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files/${fileId}`, {
      headers: { ...session(s.owner), [BRIDGE_RENDER_HEADER]: s.renderId },
    });
    await inGet.promise;
    await deleteArtifactFile({ db: hub.db, blobs }, ownerPrincipal, s.itemId, fileId);
    blobs.onGet = undefined;
    resumeGet.resolve();

    const raced = await getPromise;
    expect(raced.status).toBe(404);
    expect(await raced.json()).toEqual({ ok: false, error: bridgeErrorBody("not_found") });

    const allowedReads = await t.handle.sql<{ id: string }[]>`
      SELECT id FROM audit_events
      WHERE item_id = ${s.itemId} AND action = 'artifact_file.read' AND outcome = 'allowed'`;
    expect(allowedReads).toHaveLength(0);

    // Delete the item itself -> hub general 404 (NO `ok` field, NOT bridge not_found)
    await deleteItem({ db: hub.db, blobs }, ownerPrincipal, s.itemId);
    const afterItemDelete = await req(
      hub,
      `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files/${fileId}`,
      { headers: { ...session(s.owner), [BRIDGE_RENDER_HEADER]: s.renderId } },
    );
    expect(afterItemDelete.status).toBe(404);
    expect(await afterItemDelete.json()).toEqual({ error: { code: "not_found", message: "not found" } });
  });

  it("enforces write rate and overall render rate on bridge file endpoints", async () => {
    const now = Date.now();
    const hub = filesHub(
      {
        BRIDGE_RATE_MAX_CALLS: "5",
        BRIDGE_RATE_WINDOW_SECONDS: "10",
        BRIDGE_WRITE_RATE_MAX_CALLS: "1",
        BRIDGE_WRITE_RATE_WINDOW_SECONDS: "10",
      },
      { now: () => now },
    );
    const s = await setupItem(hub);

    const w1 = await req(
      hub,
      `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files`,
      addFileRequest(s.renderId, s.owner, {
        name: "one.bin",
        body: new Uint8Array(4),
      }),
    );
    expect(w1.status).toBe(200);
    const fileId = ((await w1.json()) as Json).result.id as string;

    // Second write hits writeRate
    const w2 = await req(
      hub,
      `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files`,
      addFileRequest(s.renderId, s.owner, {
        name: "two.bin",
        body: new Uint8Array(4),
      }),
    );
    expect(w2.status).toBe(429);
    expect(((await w2.json()) as Json).error.code).toBe("rate_limited");

    // Reads still succeed until render rate (5) is exhausted (calls 3, 4, 5 succeed; 6th -> 429)
    for (let i = 0; i < 3; i++) {
      const r = await req(hub, `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files/${fileId}`, {
        headers: { ...session(s.owner), [BRIDGE_RENDER_HEADER]: s.renderId },
      });
      expect(r.status).toBe(200);
      await r.arrayBuffer();
    }
    const over = await req(hub, `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files/${fileId}`, {
      headers: { ...session(s.owner), [BRIDGE_RENDER_HEADER]: s.renderId },
    });
    expect(over.status).toBe(429);
    expect(((await over.json()) as Json).error.code).toBe("rate_limited");
  });

  it("runs files.add, files.list, and files.get cleanly through PgBouncer in transaction mode", async () => {
    const hub = filesHub({}, { db: (poolerPool as DbHandle).db });
    const s = await setupItem(hub);
    const payload = new TextEncoder().encode("pgbouncer-tx-mode-payload");

    const added = await req(
      hub,
      `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files`,
      addFileRequest(s.renderId, s.owner, {
        name: "pgbouncer.txt",
        mediaType: "text/plain",
        body: payload,
      }),
    );
    expect(added.status).toBe(200);
    const fileId = ((await added.json()) as Json).result.id as string;

    const listed = await req(hub, `/api/items/${s.itemId}/versions/${s.versionId}/bridge`, {
      method: "POST",
      headers: {
        ...session(s.owner),
        "Content-Type": "application/json",
        [BRIDGE_RENDER_HEADER]: s.renderId,
      },
      body: jsonCallBody("files.list", {}),
    });
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as Json).result.files.map((f: Json) => f.id)).toEqual([fileId]);

    const got = await req(hub, `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files/${fileId}`, {
      headers: { ...session(s.owner), [BRIDGE_RENDER_HEADER]: s.renderId },
    });
    expect(got.status).toBe(200);
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(payload);
  });

  it("item deletion between admission and addArtifactFile Phase 3 returns 404, writes zero artifact_file.add denials, and records one deduplicated bridge.call denial (H9)", async () => {
    const blobs = new ControlledBlobStore();
    const hub = filesHub({}, { blobs });
    const s = await setupItem(hub);

    const [ownerRow] = await t.handle.sql<{ id: string }[]>`
      SELECT id FROM users WHERE email = ${s.owner}`;
    const ownerPrincipal = { kind: "user" as const, userId: ownerRow?.id as string };

    // Delete the item during BlobStore.put so checkAddArtifactFileAdmission passes, Phase 1 reserves,
    // and Phase 3 loses access.
    blobs.onPut = async () => {
      blobs.onPut = undefined;
      await deleteItem({ db: hub.db, blobs: blobs.inner }, ownerPrincipal, s.itemId);
    };

    const res1 = await req(
      hub,
      `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files`,
      addFileRequest(s.renderId, s.owner, {
        name: "raced.txt",
        mediaType: "text/plain",
        body: new TextEncoder().encode("payload"),
      }),
    );
    expect(res1.status).toBe(404);

    // Second attempt hits admission denial and must be deduplicated with the first bridge.call denial.
    const res2 = await req(
      hub,
      `/api/items/${s.itemId}/versions/${s.versionId}/bridge/files`,
      addFileRequest(s.renderId, s.owner, {
        name: "raced-again.txt",
        mediaType: "text/plain",
        body: new TextEncoder().encode("payload2"),
      }),
    );
    expect(res2.status).toBe(404);

    const addAudits = await t.handle.sql<{ outcome: string }[]>`
      SELECT outcome FROM audit_events WHERE item_id = ${s.itemId} AND action = 'artifact_file.add'`;
    expect(addAudits).toHaveLength(0);

    const bridgeDenials = await t.handle.sql<
      { outcome: string; reason: string | null; detail: Record<string, unknown> }[]
    >`SELECT outcome, reason, detail FROM audit_events
      WHERE item_id = ${s.itemId} AND action = 'bridge.call' ORDER BY at, id`;
    expect(bridgeDenials).toHaveLength(1);
    expect(bridgeDenials[0]).toMatchObject({
      outcome: "denied",
      detail: { method: "files.add", code: "not_found", renderId: s.renderId },
    });
  });
});
