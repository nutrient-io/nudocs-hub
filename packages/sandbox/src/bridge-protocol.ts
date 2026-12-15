// The bridge's wire contract, protocol version 2 (docs/ARCHITECTURE.md, Milestone 6, "The wire",
// "Errors a page can see", "The registry and the methods", "Configuration", M6c chunked files).
// Shared by the hub (server entry), the app page's broker (client entry) and the tests. No Node
// APIs and no dependencies: the browser bundle imports this file.
//
// A bridge message is one string, the JSON text of one object, at most
// BRIDGE_MESSAGE_MAX_CHARS characters counted as the string's `length`:
//
//   hello           {"hub":"hello","v":2}                                             the page's script
//   open            {"hub":"open","v":2}                                              the broker
//   call            {"hub":"call","v":2,"id","method","params"}                       the page's script
//   result          {"hub":"result","v":2,"id","ok":true,"result"}                    the broker
//                   {"hub":"result","v":2,"id","ok":false,"error":{...}}
//   file_add_start  {"hub":"file_add_start","v":2,"id","name","media_type"?,"size","chunks"}  page -> broker
//   file_add_ready  {"hub":"file_add_ready","v":2,"id"}                               broker -> page
//   file_add_chunk  {"hub":"file_add_chunk","v":2,"id","seq","data"}                  page -> broker
//   file_get_start  {"hub":"file_get_start","v":2,"id","ok":true,"file":{...},"chunks"}       broker -> page
//   file_get_chunk  {"hub":"file_get_chunk","v":2,"id","seq","data"}                  broker -> page
//
// Between the shim and the app page a message travels behind the mount's nonce: its 32
// characters, a line feed, the message.

export const BRIDGE_PROTOCOL_VERSION = 2;
/** A bridge message's length, in UTF-16 code units, everywhere. */
export const BRIDGE_MESSAGE_MAX_CHARS = 65536;
/** The hub's limit on a call's body: three bytes for each character of the cap. */
export const BRIDGE_REQUEST_MAX_BYTES = 196608;
/** The hub's limit on an answer's body, in UTF-8 bytes. A result message adds 45 characters. */
export const BRIDGE_ANSWER_MAX_BYTES = 65280;
/** Calls one mount's broker has in flight; the app page's own count, no limit of the hub's. */
export const BRIDGE_BROKER_MAX_IN_FLIGHT = 10;
/** File transfers one mount's broker has in flight at once. */
export const BRIDGE_BROKER_MAX_FILE_IN_FLIGHT = 2;
/** Maximum size in bytes of a file transferred over the bridge (aligned with core DEFAULT_FILES_LIMITS). */
export const BRIDGE_FILE_MAX_BYTES = 10 * 1024 * 1024;
/** Raw bytes per chunk for chunked file relay (base64 is 43,692 chars, strictly under BRIDGE_MESSAGE_MAX_CHARS). */
export const BRIDGE_FILE_CHUNK_BYTES = 32_768;
/** Maximum chunk count for a file up to BRIDGE_FILE_MAX_BYTES. */
export const BRIDGE_FILE_MAX_CHUNKS = Math.ceil(BRIDGE_FILE_MAX_BYTES / BRIDGE_FILE_CHUNK_BYTES);
/** The broker's deadline for one call. */
export const BRIDGE_BROKER_DEADLINE_MS = 25_000;
/** The page's script gives up on the bridge when no `open` came within this time. */
export const BRIDGE_OPEN_TIMEOUT_MS = 5000;
/** The page's script gives up on one call after this time. */
export const BRIDGE_PAGE_TIMEOUT_MS = 30_000;
/** The request header that names the render a call belongs to. */
export const BRIDGE_RENDER_HEADER = "X-Hub-Render";
/** The request header sent only by an app bundle that displays the visible viewer notice. */
export const BRIDGE_VIEWER_NOTICE_HEADER = "X-Hub-Viewer-Notice";
/** Headers for the hub's bridge file upload and download endpoints. */
export const BRIDGE_FILE_NAME_HEADER = "X-Hub-File-Name";
export const BRIDGE_FILE_MEDIA_TYPE_HEADER = "X-Hub-File-Media-Type";
export const BRIDGE_FILE_ID_HEADER = "X-Hub-File-Id";
export const BRIDGE_FILE_SIZE_HEADER = "X-Hub-File-Size";
/** The mount's nonce: 32 hex characters; on the two outer hops it is followed by a line feed. */
export const BRIDGE_NONCE_LENGTH = 32;
/**
 * The deepest a JSON value in an answer may nest: arrays and objects inside one another, the
 * value itself counting as 1 when it is one. A stated limit of the contract, counted by the walk,
 * so that no engine's stack decides it; the state step's values nest at most 32 levels.
 */
export const BRIDGE_JSON_MAX_DEPTH = 64;

/** The twelve codes a page can see. `unavailable` is made in the browser only. */
export const BRIDGE_ERROR_CODES = [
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
] as const;
export type BridgeErrorCode = (typeof BRIDGE_ERROR_CODES)[number];
/** The eleven codes the hub answers. */
export type BridgeHubErrorCode = Exclude<BridgeErrorCode, "unavailable">;

/** The closed set of `limit` values for `limit_reached` bridge errors. */
export const BRIDGE_LIMIT_KINDS = ["keys", "bytes", "number", "files", "file_bytes", "ai_budget"] as const;
export type BridgeLimit = (typeof BRIDGE_LIMIT_KINDS)[number];

/**
 * The HTTP status the hub sends each of its eleven codes with ("Errors a page can see"); a success
 * is 200. Core's BridgeError carries the same numbers (core does not import this package; a hub
 * test compares the two).
 */
export const BRIDGE_ERROR_STATUS: Readonly<Record<BridgeHubErrorCode, number>> = Object.freeze({
  invalid_params: 400,
  unknown_method: 400,
  not_declared: 403,
  not_effective: 403,
  not_approved: 403,
  not_found: 404,
  conflict: 409,
  not_an_integer: 409,
  limit_reached: 409,
  too_large: 413,
  rate_limited: 429,
});

export type BridgeErrorBody =
  | {
      code:
        | "invalid_params"
        | "unknown_method"
        | "not_found"
        | "not_an_integer"
        | "too_large"
        | "unavailable";
      message: string;
    }
  | { code: "not_declared" | "not_effective" | "not_approved"; message: string; capability: string }
  | { code: "conflict"; message: string; current_version: number }
  | { code: "limit_reached"; message: string; limit: BridgeLimit }
  | { code: "rate_limited"; message: string; retry_after_ms: number };

export type BridgeHttpAnswer = { ok: true; result: unknown } | { ok: false; error: BridgeErrorBody };

export interface BridgeCall {
  id: string;
  method: string;
  params: Record<string, unknown>;
}

// ---- the extra field of each code, and its kind --------------------------------------------

type ExtraKind = "capability" | "whole" | "limit";
const EXTRA: Record<BridgeErrorCode, { field: string; kind: ExtraKind } | null> = {
  invalid_params: null,
  unknown_method: null,
  not_declared: { field: "capability", kind: "capability" },
  not_effective: { field: "capability", kind: "capability" },
  not_approved: { field: "capability", kind: "capability" },
  not_found: null,
  conflict: { field: "current_version", kind: "whole" },
  not_an_integer: null,
  limit_reached: { field: "limit", kind: "limit" },
  too_large: null,
  rate_limited: { field: "retry_after_ms", kind: "whole" },
  unavailable: null,
};

/** The extra field's name for each code that has one (the page's script carries this table). */
export const BRIDGE_ERROR_EXTRA_FIELDS: Readonly<Partial<Record<BridgeErrorCode, string>>> = Object.freeze(
  Object.fromEntries(
    Object.entries(EXTRA)
      .filter(([, e]) => e !== null)
      .map(([code, e]) => [code, (e as { field: string }).field]),
  ),
);

const CAPABILITY_VALUE = /^[a-z0-9:-]{1,80}$/;
const LIMITS: readonly string[] = BRIDGE_LIMIT_KINDS;

function extraIsValid(kind: ExtraKind, v: unknown): boolean {
  switch (kind) {
    case "capability":
      return typeof v === "string" && CAPABILITY_VALUE.test(v);
    case "whole":
      return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
    case "limit":
      return typeof v === "string" && LIMITS.includes(v);
  }
}

const MESSAGES: Record<BridgeErrorCode, (extra: unknown) => string> = {
  invalid_params: () => "The call or its parameters are malformed.",
  unknown_method: () => "This hub has no such method.",
  not_declared: (c) => `This page's version does not declare the capability "${String(c)}".`,
  not_effective: (c) => `The capability "${String(c)}" is not available for this item.`,
  not_approved: (c) => `The owner has not approved the capability "${String(c)}" for this item.`,
  not_found: () => "The requested file was not found.",
  conflict: () => "The value has changed since that version.",
  not_an_integer: () => "The stored value is not a whole number.",
  limit_reached: () => "A limit of this item has been reached.",
  too_large: () => "The message or the value is too large.",
  rate_limited: () => "Too many calls. Try again later.",
  unavailable: () => "The bridge is not available.",
};

function isCode(v: unknown): v is BridgeErrorCode {
  return typeof v === "string" && (BRIDGE_ERROR_CODES as readonly string[]).includes(v);
}

/**
 * The whole error object for a code: the code, its fixed text, and the one extra field of that
 * code with `extra` as its value. Throws for an unknown code, and for an extra value that is
 * missing, given to a code without one, or not of its code's kind: a defect of the caller.
 */
export function bridgeErrorBody(code: BridgeErrorCode, extra?: unknown): BridgeErrorBody {
  if (!isCode(code)) throw new TypeError(`unknown bridge error code: ${String(code)}`);
  const e = EXTRA[code];
  if (e === null) {
    if (extra !== undefined) throw new TypeError(`the bridge error ${code} has no extra field`);
    return Object.freeze({ code, message: MESSAGES[code](undefined) }) as BridgeErrorBody;
  }
  if (!extraIsValid(e.kind, extra)) throw new TypeError(`bad ${e.field} for the bridge error ${code}`);
  return Object.freeze({ code, message: MESSAGES[code](extra), [e.field]: extra }) as BridgeErrorBody;
}

/** What the browser answers for everything that is not a bridge answer. */
export const BRIDGE_UNAVAILABLE: BridgeErrorBody = bridgeErrorBody("unavailable");
/** The broker's answer to a call over its count in flight. */
export const BRIDGE_BROKER_BUSY: BridgeErrorBody = bridgeErrorBody("rate_limited", 1000);

const UNAVAILABLE_ANSWER: BridgeHttpAnswer = Object.freeze({ ok: false, error: BRIDGE_UNAVAILABLE });

// ---- parsing ---------------------------------------------------------------------------------

const ID = /^[0-9a-f]{16}$/;
const METHOD = /^[a-z]+\.[a-z_]+$/;
const METHOD_MAX = 64;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}

/** Exactly these own keys, counted over every own key: strings and symbols, enumerable or not. */
function hasExactly(o: object, keys: readonly string[]): boolean {
  const own = Reflect.ownKeys(o);
  return own.length === keys.length && keys.every((k) => own.includes(k));
}

/**
 * One read of a plain object: its own members as a fresh record, each value read once from its
 * descriptor. Null when it is not a plain object, or when any own member is a symbol, an
 * accessor or not enumerable, since JSON.stringify would skip or call it.
 */
function ownDataRecord(v: unknown): Record<string, unknown> | null {
  if (!isPlainObject(v)) return null;
  const descriptors = Object.getOwnPropertyDescriptors(v);
  const out: Record<string, unknown> = {};
  for (const k of Reflect.ownKeys(descriptors)) {
    const d = (descriptors as Record<PropertyKey, PropertyDescriptor>)[k];
    if (typeof k !== "string" || !d || !("value" in d) || d.enumerable !== true) return null;
    Object.defineProperty(out, k, { value: d.value, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/**
 * A lone UTF-16 surrogate: a high one not followed by a low one, or a low one not preceded by a
 * high one. Written without a lookbehind and without String.prototype.isWellFormed, so it runs
 * in every engine the suite covers and in Node. The page's script carries the same expression.
 */
export const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function parseObject(text: unknown): Record<string, unknown> | null {
  if (typeof text !== "string" || text.length > BRIDGE_MESSAGE_MAX_CHARS) return null;
  if (text.charCodeAt(0) === 0xfeff) return null;
  // A text that is not well-formed UTF-16 is no call: fetch sends a string body as UTF-8 and
  // writes U+FFFD for a lone surrogate, so the hub would be sent another call than this one.
  // A JSON-escaped lone surrogate is well-formed text and stays a call.
  if (LONE_SURROGATE.test(text)) return null;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  return isPlainObject(v) ? v : null;
}

/**
 * The one parser of a call: exactly the fields of a call, each of its kind, or null. Null too
 * for a text over BRIDGE_MESSAGE_MAX_CHARS and for one that starts with U+FEFF; every caller
 * checks the length before it calls, so that it can answer `too_large`.
 */
export function parseBridgeCall(text: string): BridgeCall | null {
  const o = parseObject(text);
  if (!o || !hasExactly(o, ["hub", "v", "id", "method", "params"])) return null;
  if (o.hub !== "call" || o.v !== BRIDGE_PROTOCOL_VERSION) return null;
  const { id, method, params } = o;
  if (typeof id !== "string" || !ID.test(id)) return null;
  if (typeof method !== "string" || method.length > METHOD_MAX || !METHOD.test(method)) return null;
  if (!isPlainObject(params)) return null;
  return { id, method, params };
}

/** True for exactly `{"hub":"hello","v":1}` (whitespace aside). */
export function isBridgeHello(text: string): boolean {
  const o = parseObject(text);
  return !!o && hasExactly(o, ["hub", "v"]) && o.hub === "hello" && o.v === BRIDGE_PROTOCOL_VERSION;
}

export const BRIDGE_HELLO_MESSAGE = JSON.stringify({ hub: "hello", v: BRIDGE_PROTOCOL_VERSION });
export const BRIDGE_OPEN_MESSAGE = JSON.stringify({ hub: "open", v: BRIDGE_PROTOCOL_VERSION });

/** The result message for a call's id and an answer `decodeBridgeAnswer` made. May throw. */
export function bridgeResultMessage(id: string, answer: BridgeHttpAnswer): string {
  return answer.ok
    ? JSON.stringify({ hub: "result", v: BRIDGE_PROTOCOL_VERSION, id, ok: true, result: answer.result })
    : JSON.stringify({ hub: "result", v: BRIDGE_PROTOCOL_VERSION, id, ok: false, error: answer.error });
}

// ---- JSON values -----------------------------------------------------------------------------

/**
 * A copy of `v` when it is a JSON value and nothing else at any depth: null, a boolean, a finite
 * number, a string, an array of JSON values without holes or other members, or a plain object
 * whose own members are enumerable data properties holding JSON values. Every value is read once,
 * from its descriptor, and the copy is made of what was read, so what is serialised is what was
 * checked. Null (no copy) for undefined, a BigInt, NaN and the infinities, a symbol, a function,
 * a Date or any other object that is neither a plain object nor an array, a getter, a symbol key,
 * a cycle, a hole. A member named `toJSON` that holds a JSON value is an ordinary member (a
 * function there is refused like any function). JSON.stringify silently drops or rewrites most
 * of these.
 */
function jsonCopy(v: unknown): { value: unknown } | null {
  const seen = new Set<object>();
  const copy = (x: unknown, depth = 1): { value: unknown } | null => {
    if (x === null || typeof x === "boolean" || typeof x === "string") return { value: x };
    if (typeof x === "number") return Number.isFinite(x) ? { value: x } : null;
    if (typeof x !== "object") return null;
    // A member named toJSON is ordinary JSON: JSON.stringify calls toJSON only when it is a
    // function, and a function is refused as a value, as is anything that is not a plain object
    // or array; what is serialised is this copy (review round 2).
    if (seen.has(x) || depth > BRIDGE_JSON_MAX_DEPTH) return null;
    seen.add(x);
    let out: { value: unknown } | null = null;
    if (Array.isArray(x)) {
      if (Object.getPrototypeOf(x) === Array.prototype) {
        const descriptors = Object.getOwnPropertyDescriptors(x) as unknown as Record<
          PropertyKey,
          PropertyDescriptor
        >;
        const keys = Reflect.ownKeys(descriptors);
        const length = descriptors.length?.value;
        if (typeof length === "number" && keys.length === length + 1) {
          const items: unknown[] = [];
          let ok = true;
          for (let i = 0; i < length && ok; i++) {
            const d = descriptors[String(i)];
            const item = d && "value" in d && d.enumerable === true ? copy(d.value, depth + 1) : null;
            if (item) items.push(item.value);
            else ok = false;
          }
          if (ok) out = { value: items };
        }
      }
    } else {
      const record = ownDataRecord(x);
      if (record) {
        const obj: Record<string, unknown> = {};
        let ok = true;
        for (const k of Object.keys(record)) {
          const item = copy(record[k], depth + 1);
          if (!item) {
            ok = false;
            break;
          }
          Object.defineProperty(obj, k, {
            value: item.value,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        if (ok) out = { value: obj };
      }
    }
    seen.delete(x);
    return out;
  };
  return copy(v);
}

/** True when `v` is a JSON value and nothing else at any depth (see jsonCopy). */
export function isJsonValue(v: unknown): boolean {
  return jsonCopy(v) !== null;
}

/** The length of a string in UTF-8 bytes; a lone surrogate counts as U+FFFD (3 bytes). */
export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4;
        i++;
      } else n += 3;
    } else n += 3;
  }
  return n;
}

// ---- answers ---------------------------------------------------------------------------------

/** The error a record of one makes, rebuilt by bridgeErrorBody, or null. */
function errorFromRecord(err: Record<string, unknown> | null): BridgeErrorBody | null {
  if (!err) return null;
  const code = err.code;
  if (!isCode(code) || code === "unavailable") return null;
  if (typeof err.message !== "string") return null;
  const extra = EXTRA[code];
  if (extra === null) return hasExactly(err, ["code", "message"]) ? bridgeErrorBody(code) : null;
  if (!hasExactly(err, ["code", "message", extra.field])) return null;
  const v = err[extra.field];
  return extraIsValid(extra.kind, v) ? bridgeErrorBody(code, v) : null;
}

/**
 * Decode whatever claims to be the hub's bridge answer. Never throws. Accepts an object with
 * exactly `ok: true` and a `result` that is a JSON value, and one with exactly `ok: false` and
 * an `error` that has one of the ten codes the hub answers, a string `message` and exactly the
 * extra field of its code with a value of its kind; "exactly" counts every own key, and every
 * member must be an own enumerable data property, read once. The result given back is a copy of
 * the value that was checked; the error is the one `bridgeErrorBody` makes from the code and the
 * extra value, never the object it was handed. Everything else is
 * `{ok: false, error: BRIDGE_UNAVAILABLE}`.
 */
export function decodeBridgeAnswer(value: unknown): BridgeHttpAnswer {
  try {
    const env = ownDataRecord(value);
    if (!env) return UNAVAILABLE_ANSWER;
    if (env.ok === true && hasExactly(env, ["ok", "result"])) {
      const result = jsonCopy(env.result);
      return result ? Object.freeze({ ok: true, result: result.value }) : UNAVAILABLE_ANSWER;
    }
    if (env.ok !== false || !hasExactly(env, ["ok", "error"])) return UNAVAILABLE_ANSWER;
    const error = errorFromRecord(ownDataRecord(env.error));
    return error ? Object.freeze({ ok: false, error }) : UNAVAILABLE_ANSWER;
  } catch {
    return UNAVAILABLE_ANSWER;
  }
}

/**
 * The hub's body for an answer, byte for byte what is sent. Throws, before anything is written,
 * when the answer is not exactly a bridge answer: a member that is not an own enumerable data
 * property or one too many (any own key counts), a `result` that is not a JSON value (checked
 * by walking it, because JSON.stringify drops `undefined` and writes NaN as null), an error that
 * is not exactly what `bridgeErrorBody` makes, or a body over BRIDGE_ANSWER_MAX_BYTES in UTF-8.
 * Every value is read once, and the text is written from what was checked.
 */
export function encodeBridgeAnswer(answer: BridgeHttpAnswer): string {
  const env = ownDataRecord(answer);
  if (!env) throw new TypeError("a bridge answer is a plain object of own data members");
  let text: string;
  if (env.ok === true) {
    if (!hasExactly(env, ["ok", "result"])) throw new TypeError("a success has exactly ok and result");
    const result = jsonCopy(env.result);
    if (!result) {
      throw new TypeError(`the result is not a JSON value of at most ${BRIDGE_JSON_MAX_DEPTH} levels`);
    }
    text = JSON.stringify({ ok: true, result: result.value });
  } else if (env.ok === false) {
    if (!hasExactly(env, ["ok", "error"])) throw new TypeError("an error has exactly ok and error");
    const record = ownDataRecord(env.error);
    const error = errorFromRecord(record);
    // `unavailable` is made in the browser only: the hub has no such answer.
    if (!record || !error || record.message !== error.message) {
      throw new TypeError("the error is not one bridgeErrorBody makes");
    }
    text = JSON.stringify({ ok: false, error });
  } else {
    throw new TypeError("a bridge answer has ok: true or ok: false");
  }
  const bytes = utf8Length(text);
  if (bytes > BRIDGE_ANSWER_MAX_BYTES) {
    throw new RangeError(`the answer is ${bytes} bytes, over ${BRIDGE_ANSWER_MAX_BYTES}`);
  }
  return text;
}

// ---- chunked file relay (protocol v2) --------------------------------------------------

export interface BridgeFileMeta {
  id: string;
  name: string;
  media_type: string;
  size: number;
}

export interface BridgeFileAddStart {
  id: string;
  name: string;
  mediaType?: string;
  size: number;
  chunks: number;
}

export interface BridgeFileAddReady {
  id: string;
}

export interface BridgeFileChunk {
  id: string;
  seq: number;
  data: string;
}

export interface BridgeFileGetStart {
  id: string;
  file: BridgeFileMeta;
  chunks: number;
}

export type BridgeFileDownloadAnswer =
  | { ok: true; file: BridgeFileMeta; bytes: Uint8Array }
  | { ok: false; error: BridgeErrorBody };

const FILE_FIELD_MAX = 255;
const MAX_CHUNK_BASE64_CHARS = Math.ceil(BRIDGE_FILE_CHUNK_BYTES / 3) * 4;

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_DECODE = new Int8Array(128).fill(-1);
for (let i = 0; i < B64_ALPHABET.length; i++) B64_DECODE[B64_ALPHABET.charCodeAt(i)] = i;

/** Encodes raw bytes to standard base64 (browser and Node, no dependencies). */
export function encodeBase64(bytes: Uint8Array): string {
  const len = bytes.byteLength;
  if (len === 0) return "";
  const parts: string[] = [];
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8) | (bytes[i + 2] as number);
    parts.push(
      B64_ALPHABET[(n >>> 18) & 63] as string,
      B64_ALPHABET[(n >>> 12) & 63] as string,
      B64_ALPHABET[(n >>> 6) & 63] as string,
      B64_ALPHABET[n & 63] as string,
    );
  }
  if (i < len) {
    const a = bytes[i] as number;
    const b = i + 1 < len ? (bytes[i + 1] as number) : 0;
    const n = (a << 16) | (b << 8);
    parts.push(
      B64_ALPHABET[(n >>> 18) & 63] as string,
      B64_ALPHABET[(n >>> 12) & 63] as string,
      i + 1 < len ? (B64_ALPHABET[(n >>> 6) & 63] as string) : "=",
      "=",
    );
  }
  return parts.join("");
}

/**
 * Strictly decodes standard padded base64 (no whitespace, canonical zero trailing bits). When
 * `maxBytes` is given, rejects oversize payloads BEFORE allocating the output Uint8Array.
 */
export function decodeBase64Strict(text: string, maxBytes?: number): Uint8Array | null {
  if (typeof text !== "string") return null;
  const len = text.length;
  if (len === 0) return new Uint8Array(0);
  if (len % 4 !== 0) return null;
  let pad = 0;
  if (text.charCodeAt(len - 1) === 61) pad++;
  if (text.charCodeAt(len - 2) === 61) pad++;
  const outLen = (len / 4) * 3 - pad;
  if (maxBytes !== undefined && outLen > maxBytes) return null;
  const out = new Uint8Array(outLen);
  let outPos = 0;
  const fullEnd = pad > 0 ? len - 4 : len;
  for (let i = 0; i < fullEnd; i += 4) {
    const c0 = text.charCodeAt(i);
    const c1 = text.charCodeAt(i + 1);
    const c2 = text.charCodeAt(i + 2);
    const c3 = text.charCodeAt(i + 3);
    if (c0 >= 128 || c1 >= 128 || c2 >= 128 || c3 >= 128) return null;
    const v0 = B64_DECODE[c0] as number;
    const v1 = B64_DECODE[c1] as number;
    const v2 = B64_DECODE[c2] as number;
    const v3 = B64_DECODE[c3] as number;
    if ((v0 | v1 | v2 | v3) < 0) return null;
    const n = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[outPos++] = (n >>> 16) & 0xff;
    out[outPos++] = (n >>> 8) & 0xff;
    out[outPos++] = n & 0xff;
  }
  if (pad > 0) {
    const c0 = text.charCodeAt(fullEnd);
    const c1 = text.charCodeAt(fullEnd + 1);
    if (c0 >= 128 || c1 >= 128) return null;
    const v0 = B64_DECODE[c0] as number;
    const v1 = B64_DECODE[c1] as number;
    if ((v0 | v1) < 0) return null;
    if (pad === 2) {
      if ((v1 & 0x0f) !== 0) return null;
      out[outPos++] = (v0 << 2) | (v1 >>> 4);
    } else {
      const c2 = text.charCodeAt(fullEnd + 2);
      if (c2 >= 128) return null;
      const v2 = B64_DECODE[c2] as number;
      if (v2 < 0 || (v2 & 0x03) !== 0) return null;
      const n = (v0 << 18) | (v1 << 12) | (v2 << 6);
      out[outPos++] = (n >>> 16) & 0xff;
      out[outPos++] = (n >>> 8) & 0xff;
    }
  }
  return out;
}

const HEADER_SAFE_MEDIA_TYPE = /^[\x21-\x7e](?:[\x20-\x7e]{0,253}[\x21-\x7e])?$/;
const SAFE_BRIDGE_FILE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** True when `value` is a 1–255 char printable ASCII string safe to send in an HTTP header (no CR/LF/NUL/controls/non-ASCII or outer whitespace). */
export function isHeaderSafeMediaType(value: unknown): value is string {
  return typeof value === "string" && HEADER_SAFE_MEDIA_TYPE.test(value);
}

/** True when `value` is a 1–128 char URL-segment-safe file identifier (never `.`, `..`, or containing path/query characters). */
export function isSafeBridgeFileId(value: unknown): value is string {
  return typeof value === "string" && SAFE_BRIDGE_FILE_ID.test(value);
}

export function expectedFileChunks(size: number): number {
  return size === 0 ? 0 : Math.ceil(size / BRIDGE_FILE_CHUNK_BYTES);
}

export function bridgeFileAddStartMessage(
  id: string,
  input: { name: string; media_type?: string; size: number; chunks: number },
): string {
  const payload =
    input.media_type !== undefined
      ? {
          hub: "file_add_start",
          v: BRIDGE_PROTOCOL_VERSION,
          id,
          name: input.name,
          media_type: input.media_type,
          size: input.size,
          chunks: input.chunks,
        }
      : {
          hub: "file_add_start",
          v: BRIDGE_PROTOCOL_VERSION,
          id,
          name: input.name,
          size: input.size,
          chunks: input.chunks,
        };
  return JSON.stringify(payload);
}

export function parseBridgeFileAddStart(text: string): BridgeFileAddStart | null {
  const o = parseObject(text);
  if (!o) return null;
  const hasMediaType = Object.hasOwn(o, "media_type");
  const want = hasMediaType
    ? ["hub", "v", "id", "name", "media_type", "size", "chunks"]
    : ["hub", "v", "id", "name", "size", "chunks"];
  if (!hasExactly(o, want)) return null;
  if (o.hub !== "file_add_start" || o.v !== BRIDGE_PROTOCOL_VERSION) return null;
  const { id, name, media_type, size, chunks } = o;
  if (typeof id !== "string" || !ID.test(id)) return null;
  if (typeof name !== "string" || name.length < 1 || name.length > FILE_FIELD_MAX) return null;
  if (hasMediaType) {
    if (!isHeaderSafeMediaType(media_type)) {
      return null;
    }
  }
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return null;
  if (typeof chunks !== "number" || !Number.isSafeInteger(chunks) || chunks !== expectedFileChunks(size)) {
    return null;
  }
  return hasMediaType
    ? { id, name, mediaType: media_type as string, size, chunks }
    : { id, name, size, chunks };
}

export function bridgeFileAddReadyMessage(id: string): string {
  return JSON.stringify({ hub: "file_add_ready", v: BRIDGE_PROTOCOL_VERSION, id });
}

export function parseBridgeFileAddReady(text: string): BridgeFileAddReady | null {
  const o = parseObject(text);
  if (!o || !hasExactly(o, ["hub", "v", "id"])) return null;
  if (o.hub !== "file_add_ready" || o.v !== BRIDGE_PROTOCOL_VERSION) return null;
  if (typeof o.id !== "string" || !ID.test(o.id)) return null;
  return { id: o.id };
}

function parseFileChunk(text: string, hub: "file_add_chunk" | "file_get_chunk"): BridgeFileChunk | null {
  const o = parseObject(text);
  if (!o || !hasExactly(o, ["hub", "v", "id", "seq", "data"])) return null;
  if (o.hub !== hub || o.v !== BRIDGE_PROTOCOL_VERSION) return null;
  const { id, seq, data } = o;
  if (typeof id !== "string" || !ID.test(id)) return null;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0 || seq >= BRIDGE_FILE_MAX_CHUNKS) {
    return null;
  }
  if (typeof data !== "string" || data.length > MAX_CHUNK_BASE64_CHARS) return null;
  return { id, seq, data };
}

export function bridgeFileAddChunkMessage(id: string, seq: number, data: string): string {
  return JSON.stringify({ hub: "file_add_chunk", v: BRIDGE_PROTOCOL_VERSION, id, seq, data });
}

export function parseBridgeFileAddChunk(text: string): BridgeFileChunk | null {
  return parseFileChunk(text, "file_add_chunk");
}

export function bridgeFileGetStartMessage(id: string, file: BridgeFileMeta, chunks: number): string {
  return JSON.stringify({
    hub: "file_get_start",
    v: BRIDGE_PROTOCOL_VERSION,
    id,
    ok: true,
    file: { id: file.id, name: file.name, media_type: file.media_type, size: file.size },
    chunks,
  });
}

export function parseBridgeFileGetStart(text: string): BridgeFileGetStart | null {
  const o = parseObject(text);
  if (!o || !hasExactly(o, ["hub", "v", "id", "ok", "file", "chunks"])) return null;
  if (o.hub !== "file_get_start" || o.v !== BRIDGE_PROTOCOL_VERSION || o.ok !== true) return null;
  const { id, file, chunks } = o;
  if (typeof id !== "string" || !ID.test(id)) return null;
  const f = ownDataRecord(file);
  if (!f || !hasExactly(f, ["id", "name", "media_type", "size"])) return null;
  if (!isSafeBridgeFileId(f.id)) return null;
  if (typeof f.name !== "string" || f.name.length < 1 || f.name.length > FILE_FIELD_MAX) return null;
  if (!isHeaderSafeMediaType(f.media_type)) {
    return null;
  }
  if (
    typeof f.size !== "number" ||
    !Number.isSafeInteger(f.size) ||
    f.size < 0 ||
    f.size > BRIDGE_FILE_MAX_BYTES
  ) {
    return null;
  }
  if (typeof chunks !== "number" || !Number.isSafeInteger(chunks) || chunks !== expectedFileChunks(f.size)) {
    return null;
  }
  return {
    id,
    file: { id: f.id, name: f.name, media_type: f.media_type, size: f.size },
    chunks,
  };
}

export function bridgeFileGetChunkMessage(id: string, seq: number, data: string): string {
  return JSON.stringify({ hub: "file_get_chunk", v: BRIDGE_PROTOCOL_VERSION, id, seq, data });
}

export function parseBridgeFileGetChunk(text: string): BridgeFileChunk | null {
  return parseFileChunk(text, "file_get_chunk");
}
