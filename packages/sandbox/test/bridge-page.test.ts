import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgePageScript, PAGE_PARSE_CALL_JS, type PageBridgeCheck } from "../src/bridge-page.js";
import {
  BRIDGE_FILE_CHUNK_BYTES,
  BRIDGE_FILE_MAX_BYTES,
  BRIDGE_MESSAGE_MAX_CHARS,
  BRIDGE_OPEN_MESSAGE,
  BRIDGE_UNAVAILABLE,
  bridgeErrorBody,
  bridgeFileAddReadyMessage,
  bridgeFileGetChunkMessage,
  bridgeFileGetStartMessage,
  encodeBase64,
  parseBridgeCall,
  parseBridgeFileAddChunk,
  parseBridgeFileAddStart,
} from "../src/bridge-protocol.js";
import { prepareArtifactHtml, RTC_SPEED_BUMP_SCRIPT } from "../src/index.js";
import { evaluateScript, type FakeEvent, FakeTarget, FakeWindow } from "./bridge-fakes.js";

const ORIGIN = "http://demo.content.hubcontent.test:4420";
type Hub = { capabilities: readonly string[]; call(method: string, params?: unknown): Promise<unknown> };

function boot(caps: string[] = ["state"], off: PageBridgeCheck[] = []) {
  const shim = new FakeTarget("shim");
  const win = new FakeWindow("artifact", shim);
  evaluateScript(bridgePageScript(caps, ORIGIN, off), ["window"], [win]);
  const hub = (win as unknown as { hub: Hub }).hub;
  const ev = (data: unknown, over: Partial<FakeEvent> = {}): FakeEvent => ({
    data,
    origin: ORIGIN,
    source: shim,
    ...over,
  });
  const calls = () => shim.posted.slice(1).map((p) => p.data as string); // [0] is the hello
  const settled = async <T>(p: Promise<T>) => {
    let out: { ok: boolean; v: unknown } | undefined;
    p.then(
      (v) => {
        out = { ok: true, v };
      },
      (v) => {
        out = { ok: false, v };
      },
    );
    await vi.advanceTimersByTimeAsync(0);
    return out;
  };
  return { shim, win, hub, ev, calls, settled };
}
const result = (id: string, rest: Record<string, unknown>) =>
  JSON.stringify({ hub: "result", v: 2, id, ...rest });
const idOf = (msg: string) => (JSON.parse(msg) as { id: string }).id;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the page's script: window.hub", () => {
  it("defines a frozen hub with the render's list, frozen, and says hello first", () => {
    const { hub, win, shim } = boot(["state"]);
    expect(Object.isFrozen(hub)).toBe(true);
    expect(Object.isFrozen(hub.capabilities)).toBe(true);
    expect(hub.capabilities).toEqual(["state"]);
    expect(Object.getOwnPropertyDescriptor(win, "hub")).toMatchObject({
      writable: false,
      configurable: false,
    });
    expect(shim.posted).toEqual([{ data: '{"hub":"hello","v":2}', target: "*" }]);
    expect(boot([]).hub.capabilities).toEqual([]);
  });

  it("holds calls until open, then sends each once; a result settles its call", async () => {
    const { hub, win, ev, calls, settled } = boot();
    const p = hub.call("state.get", { key: "a" });
    expect(calls()).toEqual([]);
    win.dispatch(ev(BRIDGE_OPEN_MESSAGE));
    expect(calls()).toHaveLength(1);
    const sent = calls()[0] as string;
    expect(parseBridgeCall(sent)).toEqual({ id: idOf(sent), method: "state.get", params: { key: "a" } });
    win.dispatch(ev(result(idOf(sent), { ok: true, result: { value: 1, version: 2 } })));
    expect(await settled(p)).toEqual({ ok: true, v: { value: 1, version: 2 } });
    // a second result for the same id, and one for an id nobody waits on, are dropped
    win.dispatch(ev(result(idOf(sent), { ok: true, result: 9 })));
    win.dispatch(ev(BRIDGE_OPEN_MESSAGE));
    expect(calls()).toHaveLength(1);
  });

  it("rejects with an object that carries the code, the message and the code's one extra field", async () => {
    const { hub, win, ev, calls, settled } = boot();
    win.dispatch(ev(BRIDGE_OPEN_MESSAGE));
    const p = hub.call("state.set", { key: "a", value: 1, if_version: 3 });
    const id = idOf(calls()[0] as string);
    win.dispatch(
      ev(
        result(id, {
          ok: false,
          error: { code: "conflict", message: "m", current_version: 5, limit: "keys", who: "x" },
        }),
      ),
    );
    const s = await settled(p);
    expect(s).toEqual({ ok: false, v: { code: "conflict", message: "m", current_version: 5 } });
    expect(Object.isFrozen(s?.v)).toBe(true);
  });

  it("rejects a BigInt and hub.call('state.get') with invalid_params and posts nothing", async () => {
    const { hub, win, ev, calls, settled } = boot();
    win.dispatch(ev(BRIDGE_OPEN_MESSAGE));
    const invalid = { ok: false, v: bridgeErrorBody("invalid_params") };
    expect(await settled(hub.call("state.get", { key: 1n }))).toEqual(invalid);
    expect(await settled(hub.call("state.get"))).toEqual(invalid);
    expect(await settled(hub.call("State.get", {}))).toEqual(invalid);
    expect(await settled(hub.call("state.get", []))).toEqual(invalid);
    const tooLong = "x".repeat(BRIDGE_MESSAGE_MAX_CHARS);
    expect(await settled(hub.call("state.set", { key: "a", value: tooLong }))).toEqual({
      ok: false,
      v: bridgeErrorBody("too_large"),
    });
    expect(calls()).toEqual([]);
  });

  it("closes the bridge when no open comes: waiting and later calls reject with unavailable", async () => {
    const { hub, win, ev, calls, settled } = boot();
    const p = hub.call("state.get", { key: "a" });
    let out: unknown;
    p.catch((e) => {
      out = e;
    });
    await vi.advanceTimersByTimeAsync(4999);
    expect(out).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(out).toEqual(BRIDGE_UNAVAILABLE);
    expect(await settled(hub.call("state.get", { key: "b" }))).toEqual({ ok: false, v: BRIDGE_UNAVAILABLE });
    win.dispatch(ev(BRIDGE_OPEN_MESSAGE)); // too late: the bridge stays closed
    expect(await settled(hub.call("state.get", { key: "c" }))).toEqual({ ok: false, v: BRIDGE_UNAVAILABLE });
    expect(calls()).toEqual([]);
  });

  it("rejects a call with no result after 30 s with unavailable", async () => {
    const { hub, win, ev } = boot();
    win.dispatch(ev(BRIDGE_OPEN_MESSAGE));
    let out: unknown;
    hub.call("state.get", { key: "a" }).catch((e) => {
      out = e;
    });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(out).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(out).toEqual(BRIDGE_UNAVAILABLE);
  });
});

describe("the page's script: each check of the last hop drops an event wrong in that one thing", () => {
  // The event is an `open` right in every other way; accepted, it lets the held call go out.
  const cases: [PageBridgeCheck, (b: ReturnType<typeof boot>) => FakeEvent][] = [
    ["type", (b) => b.ev(new String(BRIDGE_OPEN_MESSAGE))],
    ["length", (b) => b.ev(BRIDGE_OPEN_MESSAGE + " ".repeat(BRIDGE_MESSAGE_MAX_CHARS - 19))],
    ["source", (b) => b.ev(BRIDGE_OPEN_MESSAGE, { source: new FakeTarget("other") })],
    ["origin", (b) => b.ev(BRIDGE_OPEN_MESSAGE, { origin: "null" })],
  ];
  for (const [check, wrong] of cases) {
    it(`${check}: dropped; with that check taken out, accepted`, () => {
      const b = boot();
      const e = wrong(b);
      if (check === "length") expect((e.data as string).length).toBe(BRIDGE_MESSAGE_MAX_CHARS + 1);
      void b.hub.call("state.get", { key: "a" }).catch(() => {});
      b.win.dispatch(e);
      expect(b.calls(), "dropped").toEqual([]);
      const off = boot(["state"], [check]);
      void off.hub.call("state.get", { key: "a" }).catch(() => {});
      off.win.dispatch(wrong(off));
      expect(off.calls(), "accepted with the check out").toHaveLength(1);
    });
  }
});

describe("the page's copy of parseBridgeCall", () => {
  const pageParse = new Function(`return (${PAGE_PARSE_CALL_JS});`)() as (t: unknown) => unknown;
  const ID = "0123456789abcdef";
  const call = (over: Record<string, unknown> = {}) =>
    JSON.stringify({ hub: "call", v: 2, id: ID, method: "state.get", params: { key: "k" }, ...over });
  it("agrees with parseBridgeCall on every case", () => {
    const pad = (n: number) => {
      const base = call({ params: { p: "" } }).length;
      return call({ params: { p: "x".repeat(n - base) } });
    };
    const HIGH = String.fromCharCode(0xd800);
    const LOW = String.fromCharCode(0xdc00);
    const corpus = [
      // final review F1: literal lone surrogates (JSON.stringify would escape them, so they are
      // put into the text by hand), a literal pair, an escaped lone surrogate
      call({ params: { v: "LONE" } }).replace("LONE", HIGH),
      call({ params: { v: "LONE" } }).replace("LONE", `${LOW}x`),
      call({ params: { v: "LONE" } }).replace("LONE", `${HIGH}${LOW}`),
      call().replace('"key":"k"', '"key":"\\ud800"'),
      call(),
      call({ params: {} }),
      call({ extra: 1 }),
      call({ v: 1 }),
      call({ hub: "result" }),
      call({ id: "0123456789ABCDEF" }),
      call({ id: 1 }),
      call({ method: "a.b" }),
      call({ method: "a" }),
      call({ method: `a.${"b".repeat(62)}` }),
      call({ method: `a.${"b".repeat(63)}` }),
      call({ params: [] }),
      call({ params: null }),
      `\uFEFF${call()}`,
      ` ${call()}`,
      pad(65536),
      pad(65537),
      call().replace('"hub"', '"__proto__":{},"hub"'),
      "[]",
      "nope",
      "",
    ];
    for (const t of corpus) expect(pageParse(t), JSON.stringify(t.slice(0, 60))).toEqual(parseBridgeCall(t));
    // and the lone ones are refused by both, the pair and the escaped one taken by both
    expect([corpus[0], corpus[1], corpus[2], corpus[3]].map((t) => pageParse(t) === null)).toEqual([
      true,
      true,
      false,
      false,
    ]);
    expect(pageParse(pad(65536))).not.toBeNull();
  });
});

describe("prepareArtifactHtml with the two new options", () => {
  const SAMPLE = `<!doctype html><title>t</title><h1 id="x">a</h1><script>document.title="b"</script><link rel=preconnect href=http://e.test><img src="data:,">`;
  const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
  it("given the mode alone, makes today's bytes (sha256 read on main at 4f0049d)", () => {
    expect(sha(prepareArtifactHtml(SAMPLE, { mode: "interactive" }).html)).toBe(
      "12d5b8cde961fea45739f2243c3db9a3a6021dbbe641230fb68dae34ae062a2c",
    );
    expect(sha(prepareArtifactHtml(SAMPLE, { mode: "static" }).html)).toBe(
      "c86172a6ff363ab4695a0fe67744afb7f0f3ea01771c5ceb12189254a9f5833a",
    );
  });
  it("interactive: one more script, after the speed bump and before the page's content", () => {
    const html = prepareArtifactHtml(SAMPLE, {
      mode: "interactive",
      capabilities: ["state"],
      contentOrigin: ORIGIN,
    }).html;
    const page = `<script>${bridgePageScript(["state"], ORIGIN)}</script>`;
    const bump = `<script>${RTC_SPEED_BUMP_SCRIPT}</script>`;
    expect(html).toBe(prepareArtifactHtml(SAMPLE, { mode: "interactive" }).html.replace(bump, bump + page));
    expect(html.indexOf(bump)).toBeLessThan(html.indexOf(page));
    expect(html.indexOf(page)).toBeLessThan(html.indexOf("<body>"));
    // the empty list is injected too: the page learns it has nothing
    expect(
      prepareArtifactHtml(SAMPLE, { mode: "interactive", capabilities: [], contentOrigin: ORIGIN }).html,
    ).toContain(`<script>${bridgePageScript([], ORIGIN)}</script>`);
  });
  it("static: nothing is injected", () => {
    expect(
      prepareArtifactHtml(SAMPLE, { mode: "static", capabilities: ["state"], contentOrigin: ORIGIN }).html,
    ).toBe(prepareArtifactHtml(SAMPLE, { mode: "static" }).html);
  });
  it("takes the two options together or not at all", () => {
    expect(() => prepareArtifactHtml(SAMPLE, { mode: "interactive", capabilities: ["state"] })).toThrow();
    expect(() => prepareArtifactHtml(SAMPLE, { mode: "interactive", contentOrigin: ORIGIN })).toThrow();
    expect(() => prepareArtifactHtml(SAMPLE, { mode: "static", contentOrigin: ORIGIN })).toThrow();
  });
  it("refuses a value that is not a capability name or an origin", () => {
    const bad: [unknown, unknown][] = [
      [["</script><script>alert(1)</script>"], ORIGIN],
      [["state", "state"], ORIGIN],
      [["State"], ORIGIN],
      [["connector:"], ORIGIN],
      [["state\u2028"], ORIGIN],
      ["state", ORIGIN],
      [[1], ORIGIN],
      [["state"], `${ORIGIN}/`],
      [["state"], `${ORIGIN}/x</script>`],
      [["state"], "javascript:alert(1)"],
      [["state"], "null"],
      [["state"], `${ORIGIN}#nonce`],
      [["state"], 42],
    ];
    for (const [capabilities, contentOrigin] of bad)
      expect(
        () =>
          prepareArtifactHtml(SAMPLE, {
            mode: "interactive",
            capabilities: capabilities as string[],
            contentOrigin: contentOrigin as string,
          }),
        JSON.stringify([capabilities, contentOrigin]),
      ).toThrow();
    expect(
      prepareArtifactHtml(SAMPLE, {
        mode: "interactive",
        capabilities: ["ai", "connector:crm-2", "files", "state", "viewer"],
        contentOrigin: "https://abc.content.example",
      }).html,
    ).toContain('["ai","connector:crm-2","files","state","viewer"]');
  });
  it("writes the values so that nothing in them can end the script element or the string", () => {
    const text = bridgePageScript(["state"], "http://a.test</script><!--\u2028");
    expect(text).not.toMatch(/<\/script|<!--|\u2028/);
    expect(text).toContain('"http://a.test\\u003c/script\\u003e\\u003c!--\\u2028"');
  });
});

// Review round 1, F1: the page's script reads event.data once, and its type and length before
// it reads the event's source or origin.
describe("the page's script reads data once, and type and length first (review F1)", () => {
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
  const big = BRIDGE_OPEN_MESSAGE + " ".repeat(BRIDGE_MESSAGE_MAX_CHARS - 19);
  it("an over-cap string from the shim: neither source nor origin is read", () => {
    const b = boot();
    const reads: string[] = [];
    b.win.dispatch(spied(reads, big, ORIGIN, b.shim));
    expect(reads).toEqual(["data"]);
    const o = boot(["state"], ["length"]);
    const r2: string[] = [];
    o.win.dispatch(spied(r2, big, ORIGIN, o.shim));
    expect(r2).toContain("source");
  });
  it("data that is not a string: neither source nor origin is read", () => {
    const b = boot();
    const reads: string[] = [];
    b.win.dispatch(spied(reads, { hub: "open", v: 2 }, ORIGIN, b.shim));
    expect(reads).toEqual(["data"]);
  });
});

// Review round 2, F5: params holding a member named toJSON reach the shim unchanged.
describe("the page's script sends a toJSON member unchanged (review F5)", () => {
  it("a call whose params hold {toJSON: 1} is sent as written, and parses", () => {
    const b = boot();
    b.win.dispatch(b.ev(BRIDGE_OPEN_MESSAGE));
    void b.hub.call("state.set", { key: "k", value: { toJSON: 1 } }).catch(() => {});
    const sent = b.calls()[0] as string;
    expect(sent).toContain('"params":{"key":"k","value":{"toJSON":1}}');
    expect(parseBridgeCall(sent)?.params).toEqual({ key: "k", value: { toJSON: 1 } });
  });
});

// Final review (docs), D19: a sparse capability list is refused; Array.prototype.every skips holes.
describe("prepareArtifactHtml refuses a sparse capability list (final review D19)", () => {
  it("a list with a hole throws", () => {
    const sparse = ["state"];
    sparse[2] = "files";
    expect(sparse.length).toBe(3);
    expect(
      () =>
        prepareArtifactHtml("<p>x</p>", { mode: "interactive", capabilities: sparse, contentOrigin: ORIGIN }),
      "a sparse capability list must be refused",
    ).toThrow();
  });
});

describe("the page's script: chunked files.add and files.get (protocol v2)", () => {
  it("files.add sends file_add_start, waits for file_add_ready, then streams <= 65536-char chunks", async () => {
    const b = boot(["files"]);
    b.win.dispatch(b.ev(BRIDGE_OPEN_MESSAGE));
    const payload = new Uint8Array(BRIDGE_FILE_CHUNK_BYTES * 2 + 17);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 37) & 0xff;
    const copy = payload.slice();
    const p = b.hub.call("files.add", {
      name: "blob.bin",
      media_type: "application/octet-stream",
      data: payload,
    });
    // Mutating the caller's Uint8Array after call() must not corrupt the transfer.
    payload.fill(0);
    expect(b.calls()).toHaveLength(1);
    const start = parseBridgeFileAddStart(b.calls()[0] as string);
    expect(start).toEqual({
      id: expect.any(String),
      name: "blob.bin",
      mediaType: "application/octet-stream",
      size: copy.length,
      chunks: 3,
    });
    const id = start?.id as string;
    b.win.dispatch(b.ev(bridgeFileAddReadyMessage(id)));
    const posted = b.calls().slice(1);
    expect(posted).toHaveLength(3);
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < 3; i++) {
      const text = posted[i] as string;
      expect(text.length).toBeLessThanOrEqual(BRIDGE_MESSAGE_MAX_CHARS);
      const parsed = parseBridgeFileAddChunk(text);
      expect(parsed?.id).toBe(id);
      expect(parsed?.seq).toBe(i);
      chunks.push(Buffer.from(parsed?.data ?? "", "base64"));
    }
    expect(Buffer.concat(chunks)).toEqual(Buffer.from(copy));
    const meta = {
      id: "af_1",
      name: "blob.bin",
      media_type: "application/octet-stream",
      size: copy.length,
      created_at: "2026-01-01T00:00:00.000Z",
    };
    b.win.dispatch(b.ev(result(id, { ok: true, result: meta })));
    expect(await b.settled(p)).toEqual({ ok: true, v: meta });
  });

  it("files.add accepts bounded base64, empty files, and rejects invalid or oversize payloads without posting", async () => {
    const b = boot(["files"]);
    b.win.dispatch(b.ev(BRIDGE_OPEN_MESSAGE));
    // Valid base64
    const p1 = b.hub.call("files.add", {
      name: "note.txt",
      data: encodeBase64(new TextEncoder().encode("hello")),
    });
    const s1 = parseBridgeFileAddStart(b.calls()[0] as string);
    expect(s1).toMatchObject({ name: "note.txt", size: 5, chunks: 1 });
    b.win.dispatch(b.ev(bridgeFileAddReadyMessage(s1?.id as string)));
    expect(parseBridgeFileAddChunk(b.calls()[1] as string)?.data).toBe("aGVsbG8=");
    b.win.dispatch(b.ev(result(s1?.id as string, { ok: true, result: { id: "af_2" } })));
    expect(await b.settled(p1)).toEqual({ ok: true, v: { id: "af_2" } });

    // Early broker refusal before file_add_ready (e.g. too_large under lowered hub limit)
    const beforeCount = b.calls().length;
    const p2 = b.hub.call("files.add", { name: "big.bin", data: new Uint8Array(100) });
    const s2 = parseBridgeFileAddStart(b.calls()[beforeCount] as string);
    b.win.dispatch(b.ev(result(s2?.id as string, { ok: false, error: bridgeErrorBody("too_large") })));
    expect(await b.settled(p2)).toEqual({ ok: false, v: bridgeErrorBody("too_large") });
    expect(b.calls()).toHaveLength(beforeCount + 1); // zero chunks sent!

    // Local rejections: invalid params and > BRIDGE_FILE_MAX_BYTES
    const invalid = { ok: false, v: bridgeErrorBody("invalid_params") };
    expect(await b.settled(b.hub.call("files.add", { name: "x.txt", data: "not!base64" }))).toEqual(invalid);
    expect(await b.settled(b.hub.call("files.add", { name: "x.txt", data: 123 }))).toEqual(invalid);
    expect(
      await b.settled(b.hub.call("files.add", { name: "x.txt", data: new Uint8Array(1), extra: 1 })),
    ).toEqual(invalid);
    for (const badMedia of [
      "text/plain\r\nX-Evil: 1",
      "text/plain\n",
      "text/plain\0",
      'text/plain; a="日本語"',
      " text/plain",
      "text/plain ",
    ]) {
      expect(
        await b.settled(
          b.hub.call("files.add", { name: "x.txt", media_type: badMedia, data: new Uint8Array(1) }),
        ),
        JSON.stringify(badMedia),
      ).toEqual(invalid);
    }
    for (const badName of ["", "   ", ".", "..", "../secret.txt", "a/b.txt", "a\\b.txt", "bad\nname.txt"]) {
      expect(
        await b.settled(b.hub.call("files.add", { name: badName, data: new Uint8Array(1) })),
        JSON.stringify(badName),
      ).toEqual(invalid);
    }
    expect(
      await b.settled(
        b.hub.call("files.add", { name: "x.txt", data: new Uint8Array(BRIDGE_FILE_MAX_BYTES + 1) }),
      ),
    ).toEqual({
      ok: false,
      v: bridgeErrorBody("too_large"),
    });
    expect(b.calls()).toHaveLength(beforeCount + 1);
  });

  it("files.get reassembles multi-chunk Uint8Array, handles empty files, and rejects corrupt chunks", async () => {
    const b = boot(["files"]);
    b.win.dispatch(b.ev(BRIDGE_OPEN_MESSAGE));
    const expected = new Uint8Array(BRIDGE_FILE_CHUNK_BYTES + 5);
    for (let i = 0; i < expected.length; i++) expected[i] = (255 - i) & 0xff;
    const p = b.hub.call("files.get", { id: "af_1" });
    const req = parseBridgeCall(b.calls()[0] as string);
    expect(req).toMatchObject({ method: "files.get", params: { id: "af_1" } });
    const id = req?.id as string;
    const meta = { id: "af_1", name: "a.bin", media_type: "application/octet-stream", size: expected.length };
    b.win.dispatch(b.ev(bridgeFileGetStartMessage(id, meta, 2)));
    b.win.dispatch(
      b.ev(bridgeFileGetChunkMessage(id, 0, encodeBase64(expected.subarray(0, BRIDGE_FILE_CHUNK_BYTES)))),
    );
    b.win.dispatch(
      b.ev(bridgeFileGetChunkMessage(id, 1, encodeBase64(expected.subarray(BRIDGE_FILE_CHUNK_BYTES)))),
    );
    const got = await b.settled(p);
    expect(got?.ok).toBe(true);
    const val = got?.v as { id: string; name: string; media_type: string; size: number; data: Uint8Array };
    expect(val.data).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(val.data)).toEqual(Buffer.from(expected));

    // Empty file resolves immediately on file_get_start with chunks: 0
    const pEmpty = b.hub.call("files.get", { id: "af_empty" });
    const emptyId = idOf(b.calls()[1] as string);
    b.win.dispatch(
      b.ev(
        bridgeFileGetStartMessage(
          emptyId,
          { id: "af_empty", name: "e.txt", media_type: "text/plain", size: 0 },
          0,
        ),
      ),
    );
    const gotEmpty = await b.settled(pEmpty);
    expect(gotEmpty).toEqual({
      ok: true,
      v: { id: "af_empty", name: "e.txt", media_type: "text/plain", size: 0, data: new Uint8Array(0) },
    });

    // Out-of-order chunk rejects with unavailable
    const pBad = b.hub.call("files.get", { id: "af_bad" });
    const badId = idOf(b.calls()[2] as string);
    b.win.dispatch(
      b.ev(
        bridgeFileGetStartMessage(
          badId,
          { id: "af_bad", name: "b.bin", media_type: "application/octet-stream", size: 4 },
          1,
        ),
      ),
    );
    b.win.dispatch(b.ev(bridgeFileGetChunkMessage(badId, 1, "AAAA")));
    expect(await b.settled(pBad)).toEqual({ ok: false, v: BRIDGE_UNAVAILABLE });
  });
});
