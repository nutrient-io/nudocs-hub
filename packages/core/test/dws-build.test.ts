// The DWS build producer (renditions/dws-build.ts), against the in-repo fake DWS. CI never calls
// DWS.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  DWS_BUILD_PRODUCER,
  DwsBuildProducer,
  DwsConfigError,
  dwsBuildProducerFromEnv,
  getOrBuildRendition,
  publishItem,
  type RenditionInput,
  RenditionProducerError,
} from "../src/index.js";
import { type FakeDws, startFakeDws } from "./fake-dws.js";
import { bytes, makeOrg, memoryDeps, text, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();
let dws: FakeDws;

beforeAll(async () => {
  dws = await startFakeDws();
});
afterAll(async () => {
  await dws.stop();
});
beforeEach(() => {
  dws.requests.length = 0;
  dws.echoSecrets = false;
  dws.buildDelayMs = 0;
  dws.buildContentType = "text/markdown";
  dws.buildMarkdown = (d) => `# Fake build\n\n${d.bytes.byteLength} bytes of ${d.type}\n`;
});

const producer = (extra: Partial<ConstructorParameters<typeof DwsBuildProducer>[0]> = {}) =>
  new DwsBuildProducer({ apiKey: dws.apiKey, baseUrl: dws.url, ...extra });

const PDF = bytes("%PDF-1.7\n% build source\n%%EOF\n");
const pdfInput: RenditionInput = {
  bytes: PDF,
  mediaType: "application/pdf",
  itemKind: "pdf",
  kind: "markdown",
};

/** The error a call failed with, or throws when it succeeded. */
async function failure(p: Promise<unknown>): Promise<RenditionProducerError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof RenditionProducerError) return err;
    throw err;
  }
  throw new Error("expected the producer to fail");
}

describe("DwsBuildProducer", () => {
  it("sends the bytes and Markdown instructions as multipart to /viewer/build with the key, and returns the answer", async () => {
    const received: Buffer[] = [];
    const answer = dws.buildMarkdown;
    dws.buildMarkdown = (d) => {
      received.push(d.bytes);
      return answer(d);
    };
    const out = await producer().produce(pdfInput);
    expect(received.map((b) => b.equals(Buffer.from(PDF)))).toEqual([true]);
    expect(text(out.bytes)).toBe(`# Fake build\n\n${PDF.byteLength} bytes of application/pdf\n`);
    expect(out.mediaType).toBe("text/markdown; charset=utf-8");
    expect(dws.requests).toHaveLength(1);
    const [r] = dws.requests;
    expect(r).toMatchObject({ operation: "build", method: "POST", path: "/viewer/build", keyOk: true });
    expect(r?.build?.instructions).toEqual({ parts: [{ file: "document" }], output: { type: "markdown" } });
    expect(r?.build?.files).toEqual([
      { field: "instructions", type: "application/json", filename: "blob", bytes: expect.any(Number) },
      { field: "document", type: "application/pdf", filename: "document.pdf", bytes: PDF.byteLength },
    ]);
  });

  it("sends the part under the item kind's media type, whatever the blob row says (position 7)", async () => {
    await producer().produce({ ...pdfInput, mediaType: "text/html" });
    expect(dws.requests.at(-1)?.build?.files[1]).toMatchObject({
      field: "document",
      type: "application/pdf",
      filename: "document.pdf",
    });
  });

  it("makes Markdown from pdf, docx and xlsx, and never from html", () => {
    const p = producer();
    for (const k of ["pdf", "docx", "xlsx"] as const) expect(p.supports(k, "markdown"), k).toBe(true);
    expect(p.supports("html", "markdown")).toBe(false);
    expect(p.supports("pdf", "text")).toBe(false);
    expect(p.producer).toBe(DWS_BUILD_PRODUCER);
  });

  it("sends an Office document under its own type and file name", async () => {
    const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    await producer().produce({
      bytes: bytes("PK fake"),
      mediaType: docx,
      itemKind: "docx",
      kind: "markdown",
    });
    expect(dws.requests[0]?.build?.files[1]).toMatchObject({
      field: "document",
      type: docx,
      filename: "document.docx",
    });
  });

  it("maps each refusal to its class, and never puts the key in a message", async () => {
    dws.echoSecrets = true;
    const cases: [number, unknown, string][] = [
      [403, undefined, "auth"],
      [402, undefined, "quota"],
      [429, undefined, "quota"],
      [400, { error: "monthly plan limit exceeded" }, "quota"],
      [400, undefined, "rejected"],
      [413, undefined, "rejected"],
      [422, undefined, "rejected"],
      [404, undefined, "config"],
      [408, undefined, "unavailable"],
      [500, undefined, "unavailable"],
      [503, undefined, "unavailable"],
    ];
    for (const [status, body, kind] of cases) {
      dws.failNext("build", { status, ...(body === undefined ? {} : { body }) });
      const err = await failure(producer().produce(pdfInput));
      expect({ status: err.status, kind: err.kind }, `HTTP ${status}`).toEqual({ status, kind });
      expect(err.producer).toBe(DWS_BUILD_PRODUCER);
      expect(err.message).toContain(`HTTP ${status}`);
      expect(err.message, `HTTP ${status}`).not.toContain(dws.apiKey);
    }
    // A refused key: the fake echoes the Authorization header it was sent.
    const wrongKey = `wrong_${dws.apiKey}`;
    const err = await failure(new DwsBuildProducer({ apiKey: wrongKey, baseUrl: dws.url }).produce(pdfInput));
    expect(err).toMatchObject({ kind: "auth", status: 401 });
    expect(err.message).toContain("you sent Bearer [redacted]");
    expect(err.message).not.toContain(wrongKey);
  });

  it("lets the status decide before the words of the error: auth, config, transient and size refusals stay what they are", async () => {
    const cases: [number, string, string][] = [
      [403, "This plan has no access", "auth"],
      [401, "credit card required", "auth"],
      [404, "limit", "config"],
      [408, "time limit exceeded", "unavailable"],
      [413, "file size limit exceeded", "rejected"],
      [400, "monthly plan limit exceeded", "quota"],
    ];
    for (const [status, error, kind] of cases) {
      dws.failNext("build", { status, body: { error } });
      expect((await failure(producer().produce(pdfInput))).kind, `HTTP ${status} ${error}`).toBe(kind);
    }
  });

  it("reports an error body that stalls past the timeout as unavailable, not as a refusal", async () => {
    const stalled: typeof fetch = async (_url, init) =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('{"error":"bad'));
            init?.signal?.addEventListener("abort", () => c.error(init.signal?.reason));
          },
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    const err = await failure(producer({ timeoutMs: 100, fetch: stalled }).produce(pdfInput));
    expect(err).toMatchObject({
      kind: "unavailable",
      status: null,
      message: "DWS build failed: no answer within 100 ms",
    });
  });

  it("keeps control characters out of an error message, so the failure can be recorded", async () => {
    dws.failNext("build", { status: 422, body: { error: "bad\u0000input\u001b[31m here" } });
    const err = await failure(producer().produce(pdfInput));
    expect(err.message).toBe("DWS build failed: HTTP 422 (rejected): bad input [31m here");
  });

  it("stops when the hub cancels the build through its signal (position 3)", async () => {
    dws.buildDelayMs = 2_000;
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const started = Date.now();
    const err = await failure(producer().produce({ ...pdfInput, signal: controller.signal }));
    expect(err).toMatchObject({ kind: "unavailable", status: null });
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(producer().external).toBe(true);
  });

  it("gives up after its timeout, as unavailable", async () => {
    dws.buildDelayMs = 400;
    const started = Date.now();
    const err = await failure(producer({ timeoutMs: 100 }).produce(pdfInput));
    expect(err).toMatchObject({
      kind: "unavailable",
      status: null,
      message: "DWS build failed: no answer within 100 ms",
    });
    expect(Date.now() - started).toBeLessThan(380);
  });

  it("refuses an answer longer than its cap, and keeps one exactly at it", async () => {
    dws.buildMarkdown = () => "x".repeat(1025);
    const err = await failure(producer({ maxOutputBytes: 1024 }).produce(pdfInput));
    expect(err).toMatchObject({ kind: "rejected", status: 200 });
    expect(err.message).toBe("DWS build: the Markdown is longer than 1024 bytes");
    dws.buildMarkdown = () => "y".repeat(1024);
    expect((await producer({ maxOutputBytes: 1024 }).produce(pdfInput)).bytes.byteLength).toBe(1024);
  });

  it("refuses an answer that is not Markdown or not UTF-8", async () => {
    dws.buildContentType = "text/html";
    expect(await failure(producer().produce(pdfInput))).toMatchObject({
      kind: "unavailable",
      message: "DWS build: the answer is not Markdown (text/html)",
    });
    dws.buildContentType = "text/markdown; charset=utf-8";
    dws.buildMarkdown = () => Buffer.from([0x23, 0x20, 0xff, 0xfe]);
    expect(await failure(producer().produce(pdfInput))).toMatchObject({
      kind: "unavailable",
      message: "DWS build: the answer is not UTF-8",
    });
  });

  it("reports a network failure as unavailable", async () => {
    const err = await failure(
      new DwsBuildProducer({ apiKey: dws.apiKey, baseUrl: "http://127.0.0.1:1" }).produce(pdfInput),
    );
    expect(err).toMatchObject({ kind: "unavailable", status: null });
    expect(err.message).toMatch(/^DWS build failed: network error \(/);
  });

  it("is built from DWS_API_KEY and DWS_API_URL, naming a missing or bad variable and never a value", () => {
    expect(dwsBuildProducerFromEnv({ DWS_API_KEY: " k ", DWS_API_URL: dws.url }).baseUrl).toBe(dws.url);
    expect(dwsBuildProducerFromEnv({ DWS_API_KEY: "k" }).baseUrl).toBe("https://api.nutrient.io");
    expect(() => dwsBuildProducerFromEnv({})).toThrow(new DwsConfigError(["missing DWS_API_KEY"]));
    expect(() => dwsBuildProducerFromEnv({ DWS_API_KEY: "secret-value", DWS_API_URL: "ftp://x" })).toThrow(
      new DwsConfigError(["DWS_API_URL must be an http(s) URL"]),
    );
  });

  it("serves a pdf item's rendition through the store, and records a failure without the key", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const opts = { dataClasses: ["working", "confidential"] as const, waitMs: 0, log: () => {} };
    const { item: ok } = await publishItem(deps, w.alice, {
      kind: "pdf",
      title: "DWS build source",
      bytes: PDF,
      mediaType: "application/pdf",
    });
    const r = await getOrBuildRendition(deps, w.alice, ok.id, null, { ...opts, producer: producer() });
    if (r.status !== "ready") throw new Error(`expected ready, got ${r.status}`);
    expect(r.producer).toBe(DWS_BUILD_PRODUCER);
    expect(text(r.bytes)).toContain("# Fake build");

    const { item: bad } = await publishItem(deps, w.alice, {
      kind: "pdf",
      title: "DWS build failure",
      bytes: bytes("%PDF-1.7\n% failing\n%%EOF\n"),
      mediaType: "application/pdf",
    });
    dws.failNext("build", { status: 500, body: { error: "broken\u0000 here" } });
    const f = await getOrBuildRendition(deps, w.alice, bad.id, null, { ...opts, producer: producer() });
    if (f.status !== "failed") throw new Error(`expected failed, got ${f.status}`);
    // The store keeps a fixed reason (fix-renditions, position 7); the driver's text goes to the log.
    expect(f.lastError).toBe("unavailable: the producer could not be reached or did not answer (HTTP 500)");
    expect(f.attempts).toBe(1);

    // And the key, when DWS echoes it.
    const { item: echoed } = await publishItem(deps, w.alice, {
      kind: "pdf",
      title: "DWS build echo",
      bytes: bytes("%PDF-1.7\n% echo\n%%EOF\n"),
      mediaType: "application/pdf",
    });
    dws.echoSecrets = true;
    dws.failNext("build", { status: 500 });
    const e = await getOrBuildRendition(deps, w.alice, echoed.id, null, { ...opts, producer: producer() });
    if (e.status !== "failed") throw new Error(`expected failed, got ${e.status}`);
    expect(e.lastError).toBe("unavailable: the producer could not be reached or did not answer (HTTP 500)");
    expect(e.lastError).not.toContain(dws.apiKey);
  });
});
