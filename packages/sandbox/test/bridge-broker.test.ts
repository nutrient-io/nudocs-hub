import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BRIDGE_ANSWER_MAX_BYTES,
  BRIDGE_BROKER_BUSY,
  BRIDGE_BROKER_MAX_FILE_IN_FLIGHT,
  BRIDGE_FILE_CHUNK_BYTES,
  BRIDGE_MESSAGE_MAX_CHARS,
  BRIDGE_UNAVAILABLE,
  type BridgeFileDownloadAnswer,
  type BridgeHttpAnswer,
  bridgeErrorBody,
  bridgeFileAddChunkMessage,
  bridgeFileAddStartMessage,
  bridgeResultMessage,
  encodeBase64,
} from "../src/bridge-protocol.js";
import {
  type BridgeFilesTransport,
  type BrokerCheck,
  type MountOptions,
  mountArtifact,
} from "../src/client.js";
import { type FakeEvent, FakeTarget, FakeWindow } from "./bridge-fakes.js";

const CONTENT = "http://demo.content.hubcontent.test:4420";

class FakeAppIframe {
  id = "";
  title = "";
  src = "";
  attrs: Record<string, string> = {};
  contentWindow: FakeTarget | null = new FakeTarget("shim");
  setAttribute(n: string, v: string) {
    this.attrs[n] = v;
  }
  remove() {
    this.contentWindow = null;
  }
}

interface Held {
  message: string;
  signal: AbortSignal;
  resolve(v: unknown): void;
  reject(e: unknown): void;
}

const g = globalThis as unknown as { window?: unknown; document?: unknown };
let saved: { window?: unknown; document?: unknown };
beforeEach(() => {
  saved = { window: g.window, document: g.document };
  vi.useFakeTimers();
});
afterEach(() => {
  g.window = saved.window;
  g.document = saved.document;
  vi.useRealTimers();
});

let n = 0;
const callText = (method = "state.get", params: Record<string, unknown> = { key: "k" }) =>
  JSON.stringify({ hub: "call", v: 2, id: (n++).toString(16).padStart(16, "0"), method, params });
const idOf = (m: string) => (JSON.parse(m) as { id: string }).id;

function mount(over: Partial<MountOptions> & { off?: BrokerCheck[]; withBridge?: boolean } = {}) {
  const win = new FakeWindow("app", null);
  g.window = win;
  g.document = { createElement: () => new FakeAppIframe() };
  const held: Held[] = [];
  const bridge =
    over.bridge ??
    ((message: string, signal: AbortSignal) =>
      new Promise<BridgeHttpAnswer>((resolve, reject) => held.push({ message, signal, resolve, reject })));
  const m = mountArtifact({ appendChild() {} } as unknown as Element, {
    contentOrigin: CONTENT,
    mode: "interactive",
    html: "<p>x</p>",
    ...(over.withBridge === false ? {} : { bridge }),
    ...(over.maxFileBytes !== undefined ? { maxFileBytes: over.maxFileBytes } : {}),
    ...(over.bridgeFiles ? { bridgeFiles: over.bridgeFiles } : {}),
    unsafeTestOverrides: { bridgeChecksOff: over.off ?? [] },
  });
  const iframe = m.iframe as unknown as FakeAppIframe;
  const shim = iframe.contentWindow as FakeTarget;
  const nonce = new URL(iframe.src).hash.slice(1);
  const hs = (data: Record<string, unknown>) =>
    win.dispatch({ data: { nonce, ...data }, origin: CONTENT, source: shim });
  const ready = (extra: Record<string, unknown> = { bridge: 2 }) => hs({ type: "ready", ...extra });
  const rendered = () => hs({ type: "rendered" });
  const ev = (msg: string, over2: Partial<FakeEvent> = {}): FakeEvent => ({
    data: `${nonce}\n${msg}`,
    origin: CONTENT,
    source: shim,
    ...over2,
  });
  const send = (msg: string, over2: Partial<FakeEvent> = {}) => win.dispatch(ev(msg, over2));
  /** The bridge messages the mount posted to its shim, each with the nonce checked and taken off. */
  const posted = () =>
    shim.posted
      .filter((p) => typeof p.data === "string")
      .map((p) => {
        expect(p.target).toBe(CONTENT);
        expect((p.data as string).slice(0, 33)).toBe(`${nonce}\n`);
        return JSON.parse((p.data as string).slice(33)) as Record<string, unknown>;
      });
  return { m, win, shim, nonce, ready, rendered, ev, send, posted, held };
}
type Mounted = ReturnType<typeof mount>;
const HELLO = '{"hub":"hello","v":2}';
const OPEN = { hub: "open", v: 2 };
const resultOf = (id: string, a: BridgeHttpAnswer) => ({ hub: "result", v: 2, id, ...a });

describe("the broker exists only with a bridge option and the same protocol version", () => {
  for (const [what, ready, withBridge] of [
    ["a ready without bridge", {}, true],
    ["a ready with bridge: 1", { bridge: 1 }, true],
    ["a ready with bridge: '2'", { bridge: "2" }, true],
    ["no bridge option", { bridge: 2 }, false],
  ] as const) {
    it(`${what}: no broker; the artifact is still shown`, () => {
      const t = mount({ withBridge });
      t.ready(ready);
      expect(t.shim.posted[0]?.data).toMatchObject({ type: "render", html: "<p>x</p>" });
      // between ready and rendered the listener is there for the handshake; the broker is not
      t.send(HELLO);
      t.send(callText());
      t.rendered();
      t.send(HELLO);
      expect(t.posted()).toEqual([]);
      expect(t.held).toEqual([]);
    });
  }
  it("with the version check taken out, a ready with bridge: 1 gets a broker (B6's control)", () => {
    const t = mount({ off: ["version"] });
    t.ready({ bridge: 1 });
    t.send(HELLO);
    expect(t.posted()).toEqual([OPEN]);
  });
  it("a hello is answered open, also after rendered: a mount with a broker keeps listening", () => {
    const t = mount();
    t.ready();
    t.rendered();
    t.send(HELLO);
    expect(t.posted()).toEqual([OPEN]);
  });
});

describe("the broker relays a call to the hub and the answer back", () => {
  it("sends the message unchanged and posts the decoded answer under the call's id", async () => {
    const t = mount();
    t.ready();
    const c = callText("state.set", { key: "a", value: "é" });
    t.send(c);
    expect(t.held).toHaveLength(1);
    expect(t.held[0]?.message).toBe(c);
    t.held[0]?.resolve({ ok: true, result: { version: 4 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.posted()).toEqual([resultOf(idOf(c), { ok: true, result: { version: 4 } })]);
  });
  it("drops what parseBridgeCall refuses, and answers a bridge that rejects or throws with unavailable", async () => {
    const t = mount();
    t.ready();
    t.send('{"hub":"call","v":2}');
    t.send("not json");
    expect(t.held).toEqual([]);
    const c = callText();
    t.send(c);
    t.held[0]?.reject(new Error("network"));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.posted()).toEqual([resultOf(idOf(c), { ok: false, error: BRIDGE_UNAVAILABLE })]);
    const thrower = mount({
      bridge: () => {
        throw new Error("sync");
      },
    });
    thrower.ready();
    const c2 = callText();
    thrower.send(c2);
    expect(thrower.posted()).toEqual([resultOf(idOf(c2), { ok: false, error: BRIDGE_UNAVAILABLE })]);
  });
});

describe("the broker's checks, each dropping an event wrong in that one thing", () => {
  const big = `${HELLO}${" ".repeat(BRIDGE_MESSAGE_MAX_CHARS - HELLO.length + 1)}`;
  const cases: [BrokerCheck, (t: Mounted) => FakeEvent][] = [
    ["type", (t) => ({ ...t.ev(HELLO), data: new String(`${t.nonce}\n${HELLO}`) })],
    ["length", (t) => t.ev(big)],
    ["origin", (t) => t.ev(HELLO, { origin: "http://other.content.hubcontent.test:4420" })],
    ["source", (t) => t.ev(HELLO, { source: new FakeTarget("rogue") })],
    ["nonce", (t) => ({ ...t.ev(HELLO), data: `${"f".repeat(32)}\n${HELLO}` })],
  ];
  for (const [check, wrong] of cases) {
    if (check === "length") continue;
    it(`${check}: dropped; with that check taken out, accepted`, () => {
      const t = mount();
      t.ready();
      t.win.dispatch(wrong(t));
      expect(t.posted(), "dropped").toEqual([]);
      const o = mount({ off: [check] });
      o.ready();
      o.win.dispatch(wrong(o));
      expect(o.posted(), "accepted with the check out").toEqual([OPEN]);
    });
  }
  // The length check comes before anything else is read, but a message one character over the
  // cap is also refused by isBridgeHello and parseBridgeCall, which measure first: with the
  // check out it is still dropped, so no test can show this check alone (see revert-check.log).
  it("length: a frame one character over the cap plus 33 is dropped; one at it is served", () => {
    const t = mount();
    t.ready();
    const e = cases[1]?.[1](t) as FakeEvent;
    expect((e.data as string).length).toBe(BRIDGE_MESSAGE_MAX_CHARS + 33 + 1);
    t.win.dispatch(e);
    expect(t.posted()).toEqual([]);
    t.send(`${HELLO}${" ".repeat(BRIDGE_MESSAGE_MAX_CHARS - HELLO.length)}`);
    expect(t.posted()).toEqual([OPEN]);
  });
  it("drops everything once destroyed", () => {
    const t = mount();
    t.ready();
    t.m.destroy();
    t.send(HELLO);
    t.send(callText());
    expect(t.held).toEqual([]);
  });
});

describe("the broker's count in flight and its deadline", () => {
  it("answers the eleventh call in flight with BRIDGE_BROKER_BUSY", () => {
    const t = mount();
    t.ready();
    const calls = Array.from({ length: 11 }, () => callText());
    for (const c of calls) t.send(c);
    expect(t.held).toHaveLength(10);
    expect(t.posted()).toEqual([
      resultOf(idOf(calls[10] as string), { ok: false, error: BRIDGE_BROKER_BUSY }),
    ]);
  });
  it("answers a call whose bridge never settles with unavailable at its deadline, aborts it and frees its place", async () => {
    const t = mount();
    t.ready();
    t.rendered(); // else the mount's own 10 s timeout ends it first
    const calls = Array.from({ length: 10 }, () => callText());
    for (const c of calls) t.send(c);
    await vi.advanceTimersByTimeAsync(24_999);
    expect(t.posted()).toEqual([]);
    expect(t.held[0]?.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.held.every((h) => h.signal.aborted)).toBe(true);
    expect(t.posted()).toEqual(calls.map((c) => resultOf(idOf(c), { ok: false, error: BRIDGE_UNAVAILABLE })));
    // the places are free again: ten more calls reach the bridge, none is busy
    for (let i = 0; i < 10; i++) t.send(callText());
    expect(t.held).toHaveLength(20);
    // what a bridge answers after its deadline is dropped
    t.held[0]?.resolve({ ok: true, result: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.posted()).toHaveLength(10);
  });
  it("on destroy, aborts every call in flight and answers it unavailable", () => {
    const t = mount();
    t.ready();
    const c = callText();
    t.send(c);
    const shim = t.shim;
    t.m.destroy();
    expect(t.held[0]?.signal.aborted).toBe(true);
    const strings = shim.posted.filter((p) => typeof p.data === "string");
    expect(JSON.parse(String(strings[0]?.data ?? "").slice(33))).toEqual(
      resultOf(idOf(c), { ok: false, error: BRIDGE_UNAVAILABLE }),
    );
  });
});

describe("the broker posts nothing decodeBridgeAnswer did not make", () => {
  const malformed: unknown[] = [
    { ok: true, result: 1, third: 2 },
    { ok: false, error: { code: "nope", message: "x" } },
    { ok: false, error: { code: "conflict", message: "x", current_version: 1, limit: "keys" } },
    { ok: false, error: { code: "conflict", message: "x", limit: "keys" } },
    { ok: false, error: { code: "rate_limited", message: "x", retry_after_ms: "1000" } },
    { error: { code: "forbidden", message: "alice@example.test" } },
    { ok: true, result: { a: undefined } },
    "text",
    null,
  ];
  async function relay(t: Mounted, v: unknown) {
    const c = callText();
    t.send(c);
    t.held.at(-1)?.resolve(v);
    await vi.advanceTimersByTimeAsync(0);
    return { id: idOf(c), got: t.posted().at(-1) };
  }
  it("answers unavailable for every answer that is not exactly a bridge answer", async () => {
    const t = mount();
    t.ready();
    for (const v of malformed) {
      const { id, got } = await relay(t, v);
      expect(got, JSON.stringify(v)).toEqual(resultOf(id, { ok: false, error: BRIDGE_UNAVAILABLE }));
    }
  });
  it("gives an error whose message is some other text back with the protocol's own text", async () => {
    const t = mount();
    t.ready();
    const { id, got } = await relay(t, {
      ok: false,
      error: { code: "not_approved", message: "approved by alice@example.test", capability: "state" },
    });
    expect(got).toEqual(resultOf(id, { ok: false, error: bridgeErrorBody("not_approved", "state") }));
  });
  it("with the decoder taken out, the members it would have dropped reach the shim (the control)", async () => {
    const t = mount({ off: ["decoder"] });
    t.ready();
    const { got } = await relay(t, malformed[2]);
    expect(JSON.stringify(got)).toContain('"limit":"keys"');
  });
  it("answers unavailable for a result message over the cap", async () => {
    const t = mount();
    t.ready();
    // an answer over BRIDGE_ANSWER_MAX_BYTES: the hub cannot send it, a client that is not the
    // web app's might
    const { id, got } = await relay(t, { ok: true, result: "x".repeat(BRIDGE_ANSWER_MAX_BYTES + 300) });
    expect(got).toEqual(resultOf(id, { ok: false, error: BRIDGE_UNAVAILABLE }));
  });
  // Final review, F4: the boundary itself, with the padding derived from the empty result.
  it("posts a result message of exactly BRIDGE_MESSAGE_MAX_CHARS, and answers unavailable at one more", async () => {
    const t = mount();
    t.ready();
    const rawPosts = () =>
      t.shim.posted.filter((p) => typeof p.data === "string").map((p) => p.data as string);
    const empty = bridgeResultMessage("0".repeat(16), { ok: true, result: "" }).length;
    const exact = "x".repeat(BRIDGE_MESSAGE_MAX_CHARS - empty);
    expect(bridgeResultMessage("0".repeat(16), { ok: true, result: exact }).length).toBe(
      BRIDGE_MESSAGE_MAX_CHARS,
    );
    const r1 = await relay(t, { ok: true, result: exact });
    expect(r1.got, "a result message of exactly the cap is posted").toEqual(
      resultOf(r1.id, { ok: true, result: exact }),
    );
    expect(rawPosts().at(-1)?.length).toBe(33 + BRIDGE_MESSAGE_MAX_CHARS);
    const r2 = await relay(t, { ok: true, result: `${exact}x` });
    expect(r2.got, "a result message one over the cap is answered unavailable").toEqual(
      resultOf(r2.id, { ok: false, error: BRIDGE_UNAVAILABLE }),
    );
  });
});

// Review round 1, F1: the receiver reads event.data once, and its type and length before it
// reads anything else of the event.
describe("the broker reads data once, and its type and length before origin or source (review F1)", () => {
  /** An event whose data, origin and source are getters that record each read. */
  const spied = (reads: string[], data: unknown, origin: string, source: unknown): FakeEvent =>
    ({
      get data() {
        reads.push("data");
        return data;
      },
      get origin() {
        reads.push("origin");
        return origin;
      },
      get source() {
        reads.push("source");
        return source;
      },
    }) as FakeEvent;
  const overCap = (t: Mounted) =>
    `${t.nonce}\n${HELLO}${" ".repeat(BRIDGE_MESSAGE_MAX_CHARS - HELLO.length + 1)}`;
  it("an over-cap string from its shim: neither origin nor source is read, and data once", () => {
    const t = mount();
    t.ready();
    t.rendered();
    const reads: string[] = [];
    t.win.dispatch(spied(reads, overCap(t), CONTENT, t.shim));
    expect(reads).toEqual(["data"]);
    expect(t.posted()).toEqual([]);
    // the control: the length guard taken out, the event's origin and source are read
    const o = mount({ off: ["length"] });
    o.ready();
    o.rendered();
    const r2: string[] = [];
    o.win.dispatch(spied(r2, overCap(o), CONTENT, o.shim));
    expect(r2).toContain("origin");
  });
  it("a string within the cap is read once too, and served", () => {
    const t = mount();
    t.ready();
    t.rendered();
    const reads: string[] = [];
    t.win.dispatch(spied(reads, `${t.nonce}\n${HELLO}`, CONTENT, t.shim));
    expect(reads).toEqual(["data", "origin", "source"]);
    expect(t.posted()).toEqual([OPEN]);
  });
  it("data that is not a string goes to the handshake only: no bridge code reads it", () => {
    const t = mount();
    t.ready();
    t.rendered();
    const touched: string[] = [];
    const data = {
      get length() {
        touched.push("length");
        return 1;
      },
      slice() {
        touched.push("slice");
        return "";
      },
    };
    t.win.dispatch({ data, origin: CONTENT, source: t.shim });
    expect(touched).toEqual([]);
    // the control: the type guard taken out, the bridge code reads the object's length
    const o = mount({ off: ["type"] });
    o.ready();
    o.rendered();
    o.win.dispatch({ data, origin: CONTENT, source: o.shim });
    expect(touched).toContain("length");
  });
});

// Review round 2, F7: an object after the handshake has finished is dropped on its data alone.
describe("the app page drops an object once the handshake is over, reading only its data (review F7)", () => {
  it("after rendered, an object reads nothing but data", () => {
    const t = mount();
    t.ready();
    t.rendered();
    const reads: string[] = [];
    t.win.dispatch({
      get data() {
        reads.push("data");
        return { hub: "call" };
      },
      get origin() {
        reads.push("origin");
        return CONTENT;
      },
      get source() {
        reads.push("source");
        return t.shim;
      },
    } as FakeEvent);
    expect(reads).toEqual(["data"]);
  });
  it("the handshake itself still reads origin and source while it is open, and the bridge works", () => {
    const t = mount();
    const reads: string[] = [];
    t.win.dispatch({
      get data() {
        reads.push("data");
        return { type: "ready", nonce: t.nonce, bridge: 2 };
      },
      get origin() {
        reads.push("origin");
        return CONTENT;
      },
      get source() {
        reads.push("source");
        return t.shim;
      },
    } as FakeEvent);
    // (the render is then posted to event.source, read a second time)
    expect(reads.slice(0, 3)).toEqual(["data", "origin", "source"]);
    t.rendered();
    t.send(HELLO);
    expect(t.posted()).toEqual([OPEN]);
  });
  it("a mount without a broker drops an object after rendered as well (its listener is gone)", () => {
    const t = mount({ withBridge: false });
    t.ready();
    t.rendered();
    expect(t.win.listeners).toHaveLength(0);
  });
});

// Final review, F1: a call with a literal lone surrogate never reaches the bridge.
describe("the broker drops a call text that is not well-formed UTF-16 (final review F1)", () => {
  const HIGH = String.fromCharCode(0xd800);
  const LOW = String.fromCharCode(0xdc00);
  const withValue = (v: string) =>
    `{"hub":"call","v":2,"id":"00000000000000f1","method":"state.set","params":{"key":"k","value":"${v}"}}`;
  it("a literal lone surrogate: the bridge is never called and nothing is posted", () => {
    const t = mount();
    t.ready();
    t.send(withValue(`a${HIGH}b`));
    t.send(withValue(LOW));
    expect(t.held, "the bridge callback must not be invoked").toEqual([]);
    expect(t.posted()).toEqual([]);
  });
  it("a surrogate pair and an escaped lone surrogate reach the bridge unchanged", () => {
    const t = mount();
    t.ready();
    const pair = withValue(`${HIGH}${LOW}`);
    const escaped = withValue("\\ud800");
    t.send(pair);
    t.send(escaped);
    expect(t.held.map((h) => h.message)).toEqual([pair, escaped]);
  });
});

describe("the broker's chunked file relay (protocol v2)", () => {
  it("enforces maxFileBytes and BRIDGE_BROKER_MAX_FILE_IN_FLIGHT before sending file_add_ready", async () => {
    const adds: { name: string; mediaType?: string; data: Uint8Array; resolve(v: BridgeHttpAnswer): void }[] =
      [];
    const bridgeFiles: BridgeFilesTransport = {
      add: (input) => new Promise((resolve) => adds.push({ ...input, resolve })),
      get: async () => ({ ok: false, error: bridgeErrorBody("not_found") }),
    };
    const t = mount({ maxFileBytes: 40_000, bridgeFiles });
    t.ready();

    // Oversize rejected BEFORE file_add_ready
    const bigId = "0000000000000001";
    t.send(bridgeFileAddStartMessage(bigId, { name: "huge.bin", size: 40_001, chunks: 2 }));
    expect(t.posted()).toEqual([resultOf(bigId, { ok: false, error: bridgeErrorBody("too_large") })]);

    // Up to BRIDGE_BROKER_MAX_FILE_IN_FLIGHT (2) accepted; 3rd gets BRIDGE_BROKER_BUSY
    expect(BRIDGE_BROKER_MAX_FILE_IN_FLIGHT).toBe(2);
    const id1 = "0000000000000002";
    const id2 = "0000000000000003";
    const id3 = "0000000000000004";
    t.send(bridgeFileAddStartMessage(id1, { name: "a.bin", media_type: "text/plain", size: 4, chunks: 1 }));
    t.send(bridgeFileAddStartMessage(id2, { name: "b.bin", size: 4, chunks: 1 }));
    t.send(bridgeFileAddStartMessage(id3, { name: "c.bin", size: 4, chunks: 1 }));
    expect(t.posted().slice(1)).toEqual([
      { hub: "file_add_ready", v: 2, id: id1 },
      { hub: "file_add_ready", v: 2, id: id2 },
      resultOf(id3, { ok: false, error: BRIDGE_BROKER_BUSY }),
    ]);

    // Reassemble id1 and verify bytes + mediaType reach transport
    t.send(bridgeFileAddChunkMessage(id1, 0, encodeBase64(new Uint8Array([10, 20, 30, 40]))));
    expect(adds).toHaveLength(1);
    expect(adds[0]?.name).toBe("a.bin");
    expect(adds[0]?.mediaType).toBe("text/plain");
    expect(Array.from(adds[0]?.data ?? [])).toEqual([10, 20, 30, 40]);
    adds[0]?.resolve({
      ok: true,
      result: {
        id: "af_1",
        name: "a.bin",
        media_type: "text/plain",
        size: 4,
        created_at: "2026-01-01T00:00:00.000Z",
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.posted().at(-1)).toEqual(
      resultOf(id1, {
        ok: true,
        result: {
          id: "af_1",
          name: "a.bin",
          media_type: "text/plain",
          size: 4,
          created_at: "2026-01-01T00:00:00.000Z",
        },
      }),
    );

    // Out-of-order seq on id2 settles invalid_params and frees the slot
    t.send(bridgeFileAddChunkMessage(id2, 1, encodeBase64(new Uint8Array([1, 2, 3, 4]))));
    expect(t.posted().at(-1)).toEqual(resultOf(id2, { ok: false, error: bridgeErrorBody("invalid_params") }));
    // Slot is free now
    const id4 = "0000000000000005";
    t.send(bridgeFileAddStartMessage(id4, { name: "empty.txt", size: 0, chunks: 0 }));
    expect(t.posted().at(-1)).toEqual({ hub: "file_add_ready", v: 2, id: id4 });
    expect(adds).toHaveLength(2);
    expect(adds[1]?.data.byteLength).toBe(0);
  });

  it("streams files.get in 32 KiB chunks and forwards bridge errors", async () => {
    const bytes = new Uint8Array(BRIDGE_FILE_CHUNK_BYTES + 11);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i & 0xff;
    let nextDownload: BridgeFileDownloadAnswer = {
      ok: true,
      file: { id: "af_1", name: "big.bin", media_type: "application/octet-stream", size: bytes.length },
      bytes,
    };
    const bridgeFiles: BridgeFilesTransport = {
      add: async () => ({ ok: false, error: BRIDGE_UNAVAILABLE }),
      get: async () => nextDownload,
    };
    const t = mount({ bridgeFiles });
    t.ready();
    const c1 = callText("files.get", { id: "af_1" });
    t.send(c1);
    await vi.advanceTimersByTimeAsync(0);
    const id1 = idOf(c1);
    expect(t.posted()).toEqual([
      {
        hub: "file_get_start",
        v: 2,
        id: id1,
        ok: true,
        file: { id: "af_1", name: "big.bin", media_type: "application/octet-stream", size: bytes.length },
        chunks: 2,
      },
      {
        hub: "file_get_chunk",
        v: 2,
        id: id1,
        seq: 0,
        data: encodeBase64(bytes.subarray(0, BRIDGE_FILE_CHUNK_BYTES)),
      },
      {
        hub: "file_get_chunk",
        v: 2,
        id: id1,
        seq: 1,
        data: encodeBase64(bytes.subarray(BRIDGE_FILE_CHUNK_BYTES)),
      },
    ]);

    nextDownload = { ok: false, error: bridgeErrorBody("not_found") };
    const c2 = callText("files.get", { id: "af_missing" });
    t.send(c2);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.posted().at(-1)).toEqual(resultOf(idOf(c2), { ok: false, error: bridgeErrorBody("not_found") }));

    // Path-traversal / non-segment file ids must fail closed with invalid_params without calling transport.
    let getCalls = 0;
    const t2 = mount({
      bridgeFiles: {
        add: async () => ({ ok: false, error: BRIDGE_UNAVAILABLE }),
        get: async () => {
          getCalls++;
          return nextDownload;
        },
      },
    });
    t2.ready();
    for (const badId of [".", "..", "../secret", "a/b", "a?b"]) {
      const cBad = callText("files.get", { id: badId });
      t2.send(cBad);
      await vi.advanceTimersByTimeAsync(0);
      expect(t2.posted().at(-1), badId).toEqual(
        resultOf(idOf(cBad), { ok: false, error: bridgeErrorBody("invalid_params") }),
      );
    }
    expect(getCalls).toBe(0);
  });
});
