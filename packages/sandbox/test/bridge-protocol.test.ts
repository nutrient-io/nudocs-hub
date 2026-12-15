import { describe, expect, it } from "vitest";
import {
  BRIDGE_ANSWER_MAX_BYTES,
  BRIDGE_BROKER_BUSY,
  BRIDGE_BROKER_DEADLINE_MS,
  BRIDGE_BROKER_MAX_FILE_IN_FLIGHT,
  BRIDGE_BROKER_MAX_IN_FLIGHT,
  BRIDGE_ERROR_CODES,
  BRIDGE_FILE_CHUNK_BYTES,
  BRIDGE_FILE_ID_HEADER,
  BRIDGE_FILE_MAX_BYTES,
  BRIDGE_FILE_MAX_CHUNKS,
  BRIDGE_FILE_MEDIA_TYPE_HEADER,
  BRIDGE_FILE_NAME_HEADER,
  BRIDGE_FILE_SIZE_HEADER,
  BRIDGE_JSON_MAX_DEPTH,
  BRIDGE_LIMIT_KINDS,
  BRIDGE_MESSAGE_MAX_CHARS,
  BRIDGE_OPEN_TIMEOUT_MS,
  BRIDGE_PAGE_TIMEOUT_MS,
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_RENDER_HEADER,
  BRIDGE_REQUEST_MAX_BYTES,
  BRIDGE_UNAVAILABLE,
  BRIDGE_VIEWER_NOTICE_HEADER,
  type BridgeHttpAnswer,
  bridgeErrorBody,
  bridgeFileAddChunkMessage,
  bridgeFileAddReadyMessage,
  bridgeFileAddStartMessage,
  bridgeFileGetChunkMessage,
  bridgeFileGetStartMessage,
  bridgeResultMessage,
  decodeBase64Strict,
  decodeBridgeAnswer,
  encodeBase64,
  encodeBridgeAnswer,
  expectedFileChunks,
  isBridgeHello,
  isJsonValue,
  parseBridgeCall,
  parseBridgeFileAddChunk,
  parseBridgeFileAddReady,
  parseBridgeFileAddStart,
  parseBridgeFileGetChunk,
  parseBridgeFileGetStart,
  utf8Length,
} from "../src/bridge-protocol.js";
import * as client from "../src/client.js";
import * as server from "../src/index.js";

const ID = "0123456789abcdef";
const call = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ hub: "call", v: 2, id: ID, method: "state.get", params: { key: "k" }, ...over });
/** A valid call of exactly `n` characters (padding in a string parameter). */
function callOfLength(n: number): string {
  const base = JSON.stringify({ hub: "call", v: 2, id: ID, method: "state.set", params: { pad: "" } });
  return JSON.stringify({
    hub: "call",
    v: 2,
    id: ID,
    method: "state.set",
    params: { pad: "x".repeat(n - base.length) },
  });
}
const UNAVAILABLE_ANSWER = { ok: false, error: BRIDGE_UNAVAILABLE };

describe("bridge-protocol: constants (Configuration)", () => {
  it("has the design's values", () => {
    expect(BRIDGE_PROTOCOL_VERSION).toBe(2);
    expect(BRIDGE_MESSAGE_MAX_CHARS).toBe(65536);
    expect(BRIDGE_REQUEST_MAX_BYTES).toBe(196608);
    expect(BRIDGE_REQUEST_MAX_BYTES).toBe(3 * BRIDGE_MESSAGE_MAX_CHARS);
    expect(BRIDGE_ANSWER_MAX_BYTES).toBe(65280);
    expect(BRIDGE_BROKER_MAX_IN_FLIGHT).toBe(10);
    expect(BRIDGE_BROKER_MAX_FILE_IN_FLIGHT).toBe(2);
    expect(BRIDGE_FILE_MAX_BYTES).toBe(10 * 1024 * 1024);
    expect(BRIDGE_FILE_CHUNK_BYTES).toBe(32_768);
    expect(BRIDGE_FILE_MAX_CHUNKS).toBe(320);
    expect(BRIDGE_BROKER_DEADLINE_MS).toBe(25000);
    expect(BRIDGE_OPEN_TIMEOUT_MS).toBe(5000);
    expect(BRIDGE_PAGE_TIMEOUT_MS).toBe(30000);
    expect(BRIDGE_RENDER_HEADER).toBe("X-Hub-Render");
    expect(BRIDGE_VIEWER_NOTICE_HEADER).toBe("X-Hub-Viewer-Notice");
    expect(BRIDGE_FILE_NAME_HEADER).toBe("X-Hub-File-Name");
    expect(BRIDGE_FILE_MEDIA_TYPE_HEADER).toBe("X-Hub-File-Media-Type");
    expect(BRIDGE_FILE_ID_HEADER).toBe("X-Hub-File-Id");
    expect(BRIDGE_FILE_SIZE_HEADER).toBe("X-Hub-File-Size");
    expect([...BRIDGE_ERROR_CODES].sort()).toEqual(
      [
        "invalid_params",
        "unknown_method",
        "not_declared",
        "not_effective",
        "not_approved",
        "not_found",
        "conflict",
        "not_an_integer",
        "limit_reached",
        "too_large",
        "rate_limited",
        "unavailable",
      ].sort(),
    );
    expect([...BRIDGE_LIMIT_KINDS]).toEqual(["keys", "bytes", "number", "files", "file_bytes", "ai_budget"]);
  });
  it("a result message adds 45 characters to an answer, which leaves room under the cap", () => {
    const answer: BridgeHttpAnswer = { ok: true, result: { a: 1 } };
    expect(bridgeResultMessage(ID, answer).length - encodeBridgeAnswer(answer).length).toBe(45);
    expect(BRIDGE_ANSWER_MAX_BYTES + 45).toBeLessThanOrEqual(BRIDGE_MESSAGE_MAX_CHARS);
  });
  it("is exported from the server entry and from the client entry", () => {
    for (const entry of [server, client] as Record<string, unknown>[]) {
      for (const name of [
        "BRIDGE_PROTOCOL_VERSION",
        "BRIDGE_MESSAGE_MAX_CHARS",
        "BRIDGE_REQUEST_MAX_BYTES",
        "BRIDGE_ANSWER_MAX_BYTES",
        "BRIDGE_BROKER_MAX_IN_FLIGHT",
        "BRIDGE_BROKER_MAX_FILE_IN_FLIGHT",
        "BRIDGE_FILE_MAX_BYTES",
        "BRIDGE_FILE_CHUNK_BYTES",
        "BRIDGE_FILE_MAX_CHUNKS",
        "BRIDGE_BROKER_DEADLINE_MS",
        "BRIDGE_OPEN_TIMEOUT_MS",
        "BRIDGE_PAGE_TIMEOUT_MS",
        "BRIDGE_RENDER_HEADER",
        "BRIDGE_VIEWER_NOTICE_HEADER",
        "BRIDGE_FILE_NAME_HEADER",
        "BRIDGE_FILE_MEDIA_TYPE_HEADER",
        "BRIDGE_FILE_ID_HEADER",
        "BRIDGE_FILE_SIZE_HEADER",
        "BRIDGE_ERROR_CODES",
        "BRIDGE_LIMIT_KINDS",
        "BRIDGE_UNAVAILABLE",
        "BRIDGE_BROKER_BUSY",
        "parseBridgeCall",
        "parseBridgeFileAddStart",
        "parseBridgeFileAddReady",
        "parseBridgeFileAddChunk",
        "parseBridgeFileGetStart",
        "parseBridgeFileGetChunk",
        "bridgeErrorBody",
        "encodeBridgeAnswer",
        "decodeBridgeAnswer",
      ])
        expect(entry[name], name).toBeDefined();
    }
  });
});

describe("parseBridgeCall", () => {
  it("accepts exactly the fields of a call", () => {
    expect(parseBridgeCall(call())).toEqual({ id: ID, method: "state.get", params: { key: "k" } });
    expect(parseBridgeCall(call({ params: {} }))).toEqual({ id: ID, method: "state.get", params: {} });
  });
  it("answers null for a call of 65537 characters, and the call for one of exactly 65536", () => {
    const exact = callOfLength(65536);
    expect(exact.length).toBe(65536);
    expect(parseBridgeCall(exact)).not.toBeNull();
    const over = callOfLength(65537);
    expect(over.length).toBe(65537);
    expect(parseBridgeCall(over)).toBeNull();
  });
  it("answers null for a valid call with U+FEFF in front", () => {
    expect(parseBridgeCall(`\uFEFF${call()}`)).toBeNull();
  });
  it("refuses a member too many, a member missing, and members of the wrong kind", () => {
    const bad = [
      call({ extra: 1 }),
      JSON.stringify({ hub: "call", v: 2, id: ID, method: "state.get" }),
      JSON.stringify({ hub: "call", v: 2, method: "state.get", params: {} }),
      call({ hub: "hello" }),
      call({ hub: "result" }),
      call({ v: 1 }),
      call({ v: "2" }),
      call({ id: "0123456789ABCDEF" }),
      call({ id: "0123456789abcde" }),
      call({ id: 123 }),
      call({ method: "state" }),
      call({ method: "State.get" }),
      call({ method: "state.get2" }),
      call({ method: `a.${"b".repeat(63)}` }),
      call({ params: [] }),
      call({ params: null }),
      call({ params: "x" }),
      "[]",
      "null",
      "not json",
      `${call()}x`,
    ];
    for (const t of bad) expect(parseBridgeCall(t), t.slice(0, 80)).toBeNull();
    expect(parseBridgeCall(call({ method: `a.${"b".repeat(62)}` }))).not.toBeNull();
    expect(parseBridgeCall(call({ method: "state.list_all" }))).not.toBeNull();
  });
  it("refuses a __proto__ member", () => {
    expect(parseBridgeCall(call().replace('"hub"', '"__proto__":{},"hub"'))).toBeNull();
  });
  it("recognises a hello", () => {
    expect(isBridgeHello('{"hub":"hello","v":2}')).toBe(true);
    expect(isBridgeHello('{"hub":"hello","v":1}')).toBe(false);
    expect(isBridgeHello('{"hub":"hello","v":2,"x":1}')).toBe(false);
    expect(isBridgeHello('{"hub":"open","v":2}')).toBe(false);
  });
});

describe("bridgeErrorBody", () => {
  it("makes the whole object from the code and the one extra field", () => {
    expect(bridgeErrorBody("invalid_params")).toEqual({
      code: "invalid_params",
      message: "The call or its parameters are malformed.",
    });
    expect(Object.keys(bridgeErrorBody("not_approved", "state"))).toEqual(["code", "message", "capability"]);
    expect(bridgeErrorBody("not_approved", "state").message).toContain('"state"');
    expect(bridgeErrorBody("conflict", 7)).toMatchObject({ current_version: 7 });
    expect(bridgeErrorBody("limit_reached", "keys")).toMatchObject({ limit: "keys" });
    expect(bridgeErrorBody("limit_reached", "ai_budget")).toMatchObject({ limit: "ai_budget" });
    expect(bridgeErrorBody("rate_limited", 1000)).toMatchObject({ retry_after_ms: 1000 });
    expect(BRIDGE_BROKER_BUSY).toEqual(bridgeErrorBody("rate_limited", 1000));
    expect(BRIDGE_UNAVAILABLE).toEqual({ code: "unavailable", message: "The bridge is not available." });
    expect(Object.isFrozen(BRIDGE_UNAVAILABLE)).toBe(true);
  });
  it("throws for a missing, surplus or wrong extra value and an unknown code", () => {
    expect(() => bridgeErrorBody("conflict")).toThrow();
    expect(() => bridgeErrorBody("conflict", -1)).toThrow();
    expect(() => bridgeErrorBody("conflict", 1.5)).toThrow();
    expect(() => bridgeErrorBody("invalid_params", 1)).toThrow();
    expect(() => bridgeErrorBody("limit_reached", "rows")).toThrow();
    expect(() => bridgeErrorBody("not_declared", "State")).toThrow();
    expect(() => bridgeErrorBody("bogus" as never)).toThrow();
  });
});

describe("decodeBridgeAnswer", () => {
  it("passes a success and rebuilds every error from its code and extra value", () => {
    expect(decodeBridgeAnswer({ ok: true, result: { v: [1, "a", null] } })).toEqual({
      ok: true,
      result: { v: [1, "a", null] },
    });
    expect(decodeBridgeAnswer({ ok: true, result: null })).toEqual({ ok: true, result: null });
    for (const [code, extra] of [
      ["invalid_params"],
      ["unknown_method"],
      ["not_declared", "state"],
      ["not_effective", "connector:crm"],
      ["not_approved", "state"],
      ["conflict", 0],
      ["not_an_integer"],
      ["limit_reached", "number"],
      ["limit_reached", "ai_budget"],
      ["too_large"],
      ["rate_limited", 2000],
    ] as const) {
      const body = bridgeErrorBody(code, extra);
      expect(decodeBridgeAnswer({ ok: false, error: { ...body } }), code).toEqual({ ok: false, error: body });
    }
  });
  it("gives an error whose message is some other text back with the protocol's own text", () => {
    const d = decodeBridgeAnswer({
      ok: false,
      error: { code: "conflict", message: "alice@example.test wrote this", current_version: 3 },
    });
    expect(d).toEqual({ ok: false, error: bridgeErrorBody("conflict", 3) });
    expect(JSON.stringify(d)).not.toContain("alice");
  });
  it("gives BRIDGE_UNAVAILABLE for everything that is not exactly a bridge answer", () => {
    const bad: unknown[] = [
      { ok: true, result: 1, extra: 2 }, // a success with a third member
      { ok: false, error: { code: "nope", message: "x" } }, // an unknown code
      { ok: false, error: { code: "unavailable", message: "x" } }, // not a code the hub answers
      { ok: false, error: { code: "conflict", message: "x", current_version: 1, limit: "keys" } }, // a second extra field
      { ok: false, error: { code: "conflict", message: "x", limit: "keys" } }, // another code's extra field
      { ok: false, error: { code: "conflict", message: "x", current_version: "1" } }, // wrong kind
      { ok: false, error: { code: "rate_limited", message: "x", retry_after_ms: -5 } },
      { ok: false, error: { code: "not_approved", message: "x", capability: "<b>" } },
      { ok: false, error: { code: "invalid_params", message: "x", capability: "state" } },
      { ok: false, error: { code: "invalid_params" } },
      { ok: false, error: { code: "invalid_params", message: 1 } },
      { ok: false, error: { code: "invalid_params", message: "x" }, extra: 1 },
      { ok: false },
      { ok: true },
      { ok: "true", result: 1 },
      { error: { code: "forbidden", message: "x" } }, // the hub's general body
      { ok: true, result: undefined },
      { ok: true, result: { a: undefined } },
      { ok: true, result: Number.NaN },
      { ok: true, result: new Date(0) },
      { ok: true, result: 1n },
      null,
      undefined,
      "string",
      [],
      new Proxy(
        {},
        {
          get() {
            throw new Error("boom");
          },
        },
      ),
    ];
    for (const v of bad) expect(decodeBridgeAnswer(v)).toEqual(UNAVAILABLE_ANSWER);
  });
});

describe("encodeBridgeAnswer", () => {
  it("writes the JSON text, which comes back through decodeBridgeAnswer as the answer it was given", () => {
    const answers: BridgeHttpAnswer[] = [
      { ok: true, result: { value: "é😀", version: 3, list: [true, null, { a: [] }] } },
      { ok: true, result: null },
      { ok: false, error: bridgeErrorBody("conflict", 4) },
      { ok: false, error: bridgeErrorBody("not_approved", "state") },
      { ok: false, error: bridgeErrorBody("limit_reached", "ai_budget") },
    ];
    for (const a of answers) {
      const text = encodeBridgeAnswer(a);
      expect(text).toBe(JSON.stringify(a));
      expect(decodeBridgeAnswer(JSON.parse(text))).toEqual(a);
    }
  });
  it("accepts a body of exactly BRIDGE_ANSWER_MAX_BYTES and throws at one byte over", () => {
    const empty = encodeBridgeAnswer({ ok: true, result: "" }).length; // {"ok":true,"result":""}
    const at = { ok: true as const, result: "a".repeat(BRIDGE_ANSWER_MAX_BYTES - empty) };
    expect(utf8Length(encodeBridgeAnswer(at))).toBe(BRIDGE_ANSWER_MAX_BYTES);
    expect(() => encodeBridgeAnswer({ ok: true, result: `${at.result}a` })).toThrow(RangeError);
    // counted in UTF-8 bytes, not characters: one two-byte character in place of one ASCII one
    expect(() => encodeBridgeAnswer({ ok: true, result: `${at.result.slice(1)}é` })).toThrow(RangeError);
  });
  it("throws for a BigInt, undefined, a member that is undefined, NaN and a Date", () => {
    for (const result of [
      1n,
      undefined,
      { a: undefined },
      [1, undefined],
      Number.NaN,
      Number.POSITIVE_INFINITY,
      new Date(0),
      { toJSON: () => 1 },
      { a: () => 1 },
      Symbol("s"),
    ])
      expect(() => encodeBridgeAnswer({ ok: true, result }), String(typeof result)).toThrow(TypeError);
    expect(() => encodeBridgeAnswer({ ok: true } as never)).toThrow(TypeError);
  });
  it("throws for an error that bridgeErrorBody did not make", () => {
    expect(() =>
      encodeBridgeAnswer({ ok: false, error: { code: "conflict", message: "x", current_version: 1 } }),
    ).toThrow(TypeError);
    expect(() =>
      encodeBridgeAnswer({ ok: false, error: { ...bridgeErrorBody("too_large"), stack: "x" } as never }),
    ).toThrow(TypeError);
    expect(() => encodeBridgeAnswer({ ok: false, error: BRIDGE_UNAVAILABLE })).toThrow(TypeError);
  });
});

describe("isJsonValue", () => {
  it("refuses what JSON.stringify would drop or rewrite", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    // biome-ignore lint/suspicious/noSparseArray: a hole is the case under test
    const sparse = [1, , 3];
    const getter = Object.defineProperty({}, "a", { get: () => 1, enumerable: true });
    const hidden = Object.defineProperty({}, "a", { value: 1, enumerable: false });
    for (const v of [cyclic, sparse, getter, hidden, { [Symbol("s")]: 1 }, new Map(), Object.create({})])
      expect(isJsonValue(v)).toBe(false);
    expect(isJsonValue({ a: [1, { b: "c" }], d: null, e: false, f: -0.5 })).toBe(true);
    expect(isJsonValue(Object.create(null))).toBe(true);
  });
});

// Review round 1, F2: every value is read once, from an own data property, and what is
// serialised is the value that was checked; the exact shape is judged over every own key.
describe("one read of every value, and the exact shape over every own key (review F2)", () => {
  /** An own `result` getter that answers 1 the first time and undefined after. */
  const changing = () => {
    let reads = 0;
    return Object.defineProperty({ ok: true }, "result", {
      get: () => (reads++ === 0 ? 1 : undefined),
      enumerable: true,
    }) as unknown as BridgeHttpAnswer;
  };
  it("encodeBridgeAnswer throws for a result that is a getter, which could change between reads", () => {
    expect(() => encodeBridgeAnswer(changing())).toThrow(TypeError);
  });
  it("decodeBridgeAnswer gives BRIDGE_UNAVAILABLE for a result that is a getter", () => {
    expect(decodeBridgeAnswer(changing())).toEqual(UNAVAILABLE_ANSWER);
  });
  it("an envelope with a hidden (non-enumerable) third member is refused by both", () => {
    const hidden = Object.defineProperty({ ok: true, result: 1 }, "extra", { value: 2, enumerable: false });
    expect(() => encodeBridgeAnswer(hidden as BridgeHttpAnswer)).toThrow(TypeError);
    expect(decodeBridgeAnswer(hidden)).toEqual(UNAVAILABLE_ANSWER);
    const sym = { ok: true, result: 1, [Symbol("extra")]: 2 };
    expect(() => encodeBridgeAnswer(sym as BridgeHttpAnswer)).toThrow(TypeError);
    expect(decodeBridgeAnswer(sym)).toEqual(UNAVAILABLE_ANSWER);
    const hiddenError = Object.defineProperty({ ...bridgeErrorBody("too_large") }, "stack", {
      value: "x",
      enumerable: false,
    });
    expect(() => encodeBridgeAnswer({ ok: false, error: hiddenError })).toThrow(TypeError);
    expect(decodeBridgeAnswer({ ok: false, error: hiddenError })).toEqual(UNAVAILABLE_ANSWER);
  });
  it("a nested accessor property is refused, at any depth", () => {
    const nested = { a: [1, Object.defineProperty({}, "b", { get: () => 1, enumerable: true })] };
    expect(() => encodeBridgeAnswer({ ok: true, result: nested })).toThrow(TypeError);
    expect(decodeBridgeAnswer({ ok: true, result: nested })).toEqual(UNAVAILABLE_ANSWER);
    const errGetter = Object.defineProperty({ code: "too_large" }, "message", {
      get: () => "The message or the value is too large.",
      enumerable: true,
    });
    expect(() => encodeBridgeAnswer({ ok: false, error: errGetter as never })).toThrow(TypeError);
    expect(decodeBridgeAnswer({ ok: false, error: errGetter })).toEqual(UNAVAILABLE_ANSWER);
  });
  it("what is written is the value that was walked, not a second read of it", () => {
    // A proxy that describes one value and gives another on [[Get]]: the text holds the first.
    const target = { a: 1 };
    const proxy = new Proxy(target, { get: (t, k) => (k === "a" ? 2 : Reflect.get(t, k)) });
    expect(encodeBridgeAnswer({ ok: true, result: proxy })).toBe('{"ok":true,"result":{"a":1}}');
    expect(decodeBridgeAnswer({ ok: true, result: proxy })).toEqual({ ok: true, result: { a: 1 } });
    // and a member named __proto__ is kept as the member it is
    const parsed = JSON.parse('{"__proto__":{"x":1}}');
    expect(encodeBridgeAnswer({ ok: true, result: parsed })).toBe(
      '{"ok":true,"result":{"__proto__":{"x":1}}}',
    );
  });
});

// Review round 2, F5: a member named toJSON is ordinary JSON. JSON.stringify calls toJSON only
// when it is a function; the walk refuses a function as a value and anything that is not a plain
// object or array, and what it serialises is its own copy.
describe("a member named toJSON is ordinary JSON (review F5)", () => {
  const roundTrip = (a: BridgeHttpAnswer) => decodeBridgeAnswer(JSON.parse(encodeBridgeAnswer(a)));
  it("a result holding a toJSON member goes through the encoder and back through the decoder", () => {
    for (const result of [{ toJSON: "x" }, { a: [{ toJSON: 1 }] }, { toJSON: null, b: { toJSON: [true] } }]) {
      const a: BridgeHttpAnswer = { ok: true, result };
      expect(() => encodeBridgeAnswer(a), `the encoder takes ${JSON.stringify(result)}`).not.toThrow();
      expect(encodeBridgeAnswer(a)).toBe(JSON.stringify(a));
      expect(roundTrip(a), JSON.stringify(result)).toEqual(a);
    }
  });
  it("the decoder takes a toJSON member, from a fixture of its own", () => {
    const text = '{"ok":true,"result":{"toJSON":"x","a":[{"toJSON":1}]}}';
    expect(decodeBridgeAnswer(JSON.parse(text)), "the decoder takes a toJSON member").toEqual({
      ok: true,
      result: { toJSON: "x", a: [{ toJSON: 1 }] },
    });
  });
  it("a Date, an own toJSON that is a function and a prototype with toJSON are refused by both", () => {
    class WithToJson {
      toJSON() {
        return 1;
      }
    }
    for (const result of [new Date(0), { toJSON: () => 1 }, new WithToJson(), { a: [new Date(0)] }]) {
      expect(() => encodeBridgeAnswer({ ok: true, result }), String(result)).toThrow(TypeError);
      expect(decodeBridgeAnswer({ ok: true, result })).toEqual(UNAVAILABLE_ANSWER);
    }
  });
  it("a proxy whose membership says no and whose descriptor has a string toJSON round-trips as its copy", () => {
    const proxy = new Proxy({ toJSON: "fixture" } as Record<string, unknown>, {
      has: (t, k) => k !== "toJSON" && k in t,
    });
    const text = encodeBridgeAnswer({ ok: true, result: proxy });
    expect(text).toBe('{"ok":true,"result":{"toJSON":"fixture"}}');
    expect(decodeBridgeAnswer(JSON.parse(text))).toEqual({ ok: true, result: { toJSON: "fixture" } });
  });
});

// Review round 2, F6: the depth of a JSON value is a stated limit of the contract, counted by
// the walk, not the engine's stack.
describe("BRIDGE_JSON_MAX_DEPTH (review F6)", () => {
  /** n arrays, one inside the other, around null: depth n. */
  const nest = (n: number): unknown => {
    let v: unknown = null;
    for (let i = 0; i < n; i++) v = [v];
    return v;
  };
  it("is 64, and exported from both entries", () => {
    expect(BRIDGE_JSON_MAX_DEPTH).toBe(64);
    expect((server as Record<string, unknown>).BRIDGE_JSON_MAX_DEPTH).toBe(64);
    expect((client as Record<string, unknown>).BRIDGE_JSON_MAX_DEPTH).toBe(64);
  });
  it("a value nested exactly 64 deep round-trips", () => {
    const a: BridgeHttpAnswer = { ok: true, result: nest(64) };
    expect(() => encodeBridgeAnswer(a), "the encoder takes 64 levels").not.toThrow();
    expect(decodeBridgeAnswer(JSON.parse(encodeBridgeAnswer(a)))).toEqual(a);
  });
  it("the decoder takes 64 levels, from a fixture of its own", () => {
    const arrays = JSON.parse(`{"ok":true,"result":${"[".repeat(64)}null${"]".repeat(64)}}`);
    expect(decodeBridgeAnswer(arrays), "the decoder takes 64 levels of arrays").toEqual(arrays);
    const objects = JSON.parse(`${'{"a":'.repeat(64)}null${"}".repeat(64)}`);
    expect(
      decodeBridgeAnswer({ ok: true, result: objects }),
      "the decoder takes 64 levels of objects",
    ).toEqual({
      ok: true,
      result: objects,
    });
  });
  it("65 is refused by both", () => {
    expect(() => encodeBridgeAnswer({ ok: true, result: nest(65) })).toThrow(TypeError);
    expect(decodeBridgeAnswer({ ok: true, result: nest(65) })).toEqual(UNAVAILABLE_ANSWER);
  });
  it("3500 is refused by both, with no RangeError escaping", () => {
    const deep = JSON.parse(`${"[".repeat(3500)}null${"]".repeat(3500)}`);
    let thrown: unknown;
    try {
      encodeBridgeAnswer({ ok: true, result: deep });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(TypeError);
    expect(String((thrown as Error).message)).toContain(String(BRIDGE_JSON_MAX_DEPTH));
    expect(decodeBridgeAnswer({ ok: true, result: deep })).toEqual(UNAVAILABLE_ANSWER);
    expect(isJsonValue(deep)).toBe(false);
  });
});

// Final review, F1: a call text that is not well-formed UTF-16 (a literal lone surrogate) is no
// call: fetch would send U+FFFD in its place, and the hub would be sent another call than the
// one the broker checked. A JSON-escaped lone surrogate is an ordinary call text.
describe("a call text with a literal lone surrogate is refused (final review F1)", () => {
  const HIGH = String.fromCharCode(0xd800);
  const LOW = String.fromCharCode(0xdc00);
  const callWith = (value: string) =>
    `{"hub":"call","v":2,"id":"0123456789abcdef","method":"state.set","params":{"key":"k","value":"${value}"}}`;
  it("a lone high, a lone low, and a low before a high are null", () => {
    for (const v of [HIGH, LOW, `a${HIGH}b`, `${LOW}${HIGH}`, `${HIGH}${LOW}${LOW}`, `${HIGH}${HIGH}${LOW}`])
      expect(parseBridgeCall(callWith(v)), JSON.stringify(v)).toBeNull();
  });
  it("a surrogate pair, and an escaped lone surrogate, are calls", () => {
    expect(parseBridgeCall(callWith(`${HIGH}${LOW}`))?.params.value).toBe(`${HIGH}${LOW}`);
    expect(parseBridgeCall(callWith("\\ud800"))?.params.value).toBe(HIGH);
  });
});

describe("chunked file relay codec and schemas (protocol v2)", () => {
  it("encodes and strictly decodes base64 across padding cases and rejects malformed or oversize inputs", () => {
    for (const bytes of [
      new Uint8Array(0),
      new Uint8Array([0]),
      new Uint8Array([0, 255]),
      new Uint8Array([1, 2, 3]),
      new Uint8Array(Array.from({ length: 257 }, (_, i) => i & 0xff)),
    ]) {
      const b64 = encodeBase64(bytes);
      expect(b64).toBe(Buffer.from(bytes).toString("base64"));
      expect(decodeBase64Strict(b64)).toEqual(bytes);
    }
    // Non-canonical trailing bits, whitespace, bad padding, bad alphabet, oversize
    expect(decodeBase64Strict("AB==")).toBeNull(); // non-zero trailing bits
    expect(decodeBase64Strict("AAB=")).toBeNull(); // non-zero trailing bits
    expect(decodeBase64Strict("AAAA\n")).toBeNull();
    expect(decodeBase64Strict("AAA")).toBeNull();
    expect(decodeBase64Strict("AA=A")).toBeNull();
    expect(decodeBase64Strict("AA?A")).toBeNull();
    expect(decodeBase64Strict(encodeBase64(new Uint8Array(10)), 9)).toBeNull();
    expect(decodeBase64Strict(encodeBase64(new Uint8Array(10)), 10)?.byteLength).toBe(10);
  });

  it("serializes and strictly parses file_add_start, file_add_ready, file_add_chunk, file_get_start, file_get_chunk", () => {
    const startMsg = bridgeFileAddStartMessage(ID, {
      name: "report.csv",
      media_type: "text/csv",
      size: BRIDGE_FILE_CHUNK_BYTES + 1,
      chunks: 2,
    });
    expect(startMsg.length).toBeLessThanOrEqual(BRIDGE_MESSAGE_MAX_CHARS);
    expect(parseBridgeFileAddStart(startMsg)).toEqual({
      id: ID,
      name: "report.csv",
      mediaType: "text/csv",
      size: BRIDGE_FILE_CHUNK_BYTES + 1,
      chunks: 2,
    });
    const noMedia = bridgeFileAddStartMessage(ID, { name: "empty.bin", size: 0, chunks: 0 });
    expect(parseBridgeFileAddStart(noMedia)).toEqual({ id: ID, name: "empty.bin", size: 0, chunks: 0 });
    expect(
      parseBridgeFileAddStart(
        JSON.stringify({ hub: "file_add_start", v: 2, id: ID, name: "a.txt", size: 10, chunks: 2 }),
      ),
    ).toBeNull(); // wrong chunk count
    expect(
      parseBridgeFileAddStart(
        JSON.stringify({ hub: "file_add_start", v: 1, id: ID, name: "a.txt", size: 10, chunks: 1 }),
      ),
    ).toBeNull(); // wrong version
    for (const badMedia of [
      "text/plain\r\nX-Evil: 1",
      "text/plain\n",
      "text/plain\0",
      'text/plain; a="日本語"',
      " text/plain",
      "text/plain ",
    ]) {
      expect(
        parseBridgeFileAddStart(
          bridgeFileAddStartMessage(ID, { name: "a.txt", media_type: badMedia, size: 1, chunks: 1 }),
        ),
        JSON.stringify(badMedia),
      ).toBeNull();
    }

    const readyMsg = bridgeFileAddReadyMessage(ID);
    expect(parseBridgeFileAddReady(readyMsg)).toEqual({ id: ID });
    expect(parseBridgeFileAddReady(readyMsg.replace("}", ',"x":1}'))).toBeNull();

    const maxChunkB64 = encodeBase64(new Uint8Array(BRIDGE_FILE_CHUNK_BYTES));
    const addChunkMsg = bridgeFileAddChunkMessage(ID, 0, maxChunkB64);
    expect(addChunkMsg.length).toBeLessThanOrEqual(BRIDGE_MESSAGE_MAX_CHARS);
    expect(parseBridgeFileAddChunk(addChunkMsg)).toEqual({ id: ID, seq: 0, data: maxChunkB64 });
    expect(parseBridgeFileAddChunk(bridgeFileAddChunkMessage(ID, BRIDGE_FILE_MAX_CHUNKS, "AA=="))).toBeNull();

    const fileMeta = { id: "af_1", name: "data.bin", media_type: "application/octet-stream", size: 70_000 };
    const getStartMsg = bridgeFileGetStartMessage(ID, fileMeta, expectedFileChunks(70_000));
    expect(parseBridgeFileGetStart(getStartMsg)).toEqual({ id: ID, file: fileMeta, chunks: 3 });
    expect(
      parseBridgeFileGetStart(
        JSON.stringify({ hub: "file_get_start", v: 2, id: ID, ok: true, file: fileMeta, chunks: 2 }),
      ),
    ).toBeNull();
    expect(
      parseBridgeFileGetStart(
        bridgeFileGetStartMessage(ID, { ...fileMeta, id: ".." }, expectedFileChunks(70_000)),
      ),
    ).toBeNull();
    expect(
      parseBridgeFileGetStart(
        bridgeFileGetStartMessage(
          ID,
          { ...fileMeta, media_type: "text/plain\r\n" },
          expectedFileChunks(70_000),
        ),
      ),
    ).toBeNull();

    const getChunkMsg = bridgeFileGetChunkMessage(ID, 2, "AAAA");
    expect(parseBridgeFileGetChunk(getChunkMsg)).toEqual({ id: ID, seq: 2, data: "AAAA" });
    expect(parseBridgeFileAddChunk(getChunkMsg)).toBeNull(); // hub tag must match
  });
});
