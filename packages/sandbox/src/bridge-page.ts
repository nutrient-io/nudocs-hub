// The page's script: the one script prepareArtifactHtml adds to an interactive page when it is
// given the render's capability list and the item's content origin (docs/ARCHITECTURE.md, Milestone 6,
// "What a page author sees"). It defines the frozen `window.hub`, says hello to the shim when
// the document starts, and is the last receiver of the relay ("shim to artifact" in the hop
// table). Its text is a template literal, never a function's toString(), and the two values are
// written into it as JSON with every character that could end the script element or the string
// escaped. prepareArtifactHtml checks both values before it calls this.

import {
  BRIDGE_ERROR_CODES,
  BRIDGE_ERROR_EXTRA_FIELDS,
  BRIDGE_FILE_CHUNK_BYTES,
  BRIDGE_FILE_MAX_BYTES,
  BRIDGE_HELLO_MESSAGE,
  BRIDGE_MESSAGE_MAX_CHARS,
  BRIDGE_OPEN_TIMEOUT_MS,
  BRIDGE_PAGE_TIMEOUT_MS,
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_UNAVAILABLE,
  bridgeErrorBody,
} from "./bridge-protocol.js";

/** The page script's checks of a `message` event, in the order the hop table gives them. */
export type PageBridgeCheck = "type" | "length" | "source" | "origin";

// <, >, &, LINE SEPARATOR and PARAGRAPH SEPARATOR (written by code point, not as characters).
const UNSAFE_IN_SCRIPT = new RegExp(`[<>&${String.fromCharCode(0x2028, 0x2029)}]`, "g");

/** JSON text that is safe inside a <script> element and inside a JavaScript string. */
export function scriptValue(v: unknown): string {
  return JSON.stringify(v).replace(
    UNSAFE_IN_SCRIPT,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/**
 * The page script's copy of parseBridgeCall, as text: a function expression that uses nothing
 * but JSON and Object. It is spliced into the page's script as it stands, and a unit test runs
 * this same text against parseBridgeCall over one corpus, so the two cannot drift apart.
 */
export const PAGE_PARSE_CALL_JS = `function (t) {
    if (typeof t !== "string" || t.length > ${BRIDGE_MESSAGE_MAX_CHARS} || t.charCodeAt(0) === 0xfeff) return null;
    if (/[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])|(?:^|[^\\uD800-\\uDBFF])[\\uDC00-\\uDFFF]/.test(t)) return null;
    var o;
    try { o = JSON.parse(t); } catch (_) { return null; }
    var plain = function (v) {
      if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
      var p = Object.getPrototypeOf(v);
      return p === Object.prototype || p === null;
    };
    if (!plain(o)) return null;
    var want = ["hub", "v", "id", "method", "params"];
    var own = Object.keys(o);
    if (own.length !== want.length) return null;
    for (var i = 0; i < want.length; i++) if (!Object.prototype.hasOwnProperty.call(o, want[i])) return null;
    if (o.hub !== "call" || o.v !== ${BRIDGE_PROTOCOL_VERSION}) return null;
    if (typeof o.id !== "string" || !/^[0-9a-f]{16}$/.test(o.id)) return null;
    if (typeof o.method !== "string" || o.method.length > 64 || !/^[a-z]+\\.[a-z_]+$/.test(o.method)) return null;
    if (!plain(o.params)) return null;
    return { id: o.id, method: o.method, params: o.params };
  }`;

/**
 * The script's text for one render. `checksOff` is for the unit tests only: each name takes
 * that one check of the receiver out. prepareArtifactHtml never passes it.
 */
export function bridgePageScript(
  capabilities: readonly string[],
  contentOrigin: string,
  checksOff: readonly PageBridgeCheck[] = [],
): string {
  const hubCodes = BRIDGE_ERROR_CODES.filter((c) => c !== "unavailable");
  return `(function () {
  "use strict";
  var W = window;
  var P = W.parent;
  var CAPS = ${scriptValue(capabilities)};
  var ORIGIN = ${scriptValue(contentOrigin)};
  var OFF = ${scriptValue(checksOff)};
  var MAX = ${BRIDGE_MESSAGE_MAX_CHARS};
  var FILE_MAX = ${BRIDGE_FILE_MAX_BYTES};
  var CHUNK_BYTES = ${BRIDGE_FILE_CHUNK_BYTES};
  var V = ${BRIDGE_PROTOCOL_VERSION};
  var HELLO = ${scriptValue(BRIDGE_HELLO_MESSAGE)};
  var E_UNAVAILABLE = Object.freeze(${scriptValue(BRIDGE_UNAVAILABLE)});
  var E_INVALID = Object.freeze(${scriptValue(bridgeErrorBody("invalid_params"))});
  var E_TOO_LARGE = Object.freeze(${scriptValue(bridgeErrorBody("too_large"))});
  var CODES = ${scriptValue(hubCodes)};
  var EXTRA = ${scriptValue(BRIDGE_ERROR_EXTRA_FIELDS)};
  var LONE = /[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])|(?:^|[^\\uD800-\\uDBFF])[\\uDC00-\\uDFFF]/;
  var FILE_NAME_BAD = /[\\u061C\\u200E\\u200F\\u2028\\u2029\\u202A-\\u202E\\u2066-\\u2069\\uFEFF/\\\\]/;
  var HEADER_SAFE_ASCII = /^[\\x21-\\x7e](?:[\\x20-\\x7e]{0,253}[\\x21-\\x7e])?$/;
  var parseCall = ${PAGE_PARSE_CALL_JS};
  var hasOwn = Object.prototype.hasOwnProperty;
  var toStr = Object.prototype.toString;
  var on = function (check) { return OFF.indexOf(check) === -1; };
  var state = "waiting";
  var queue = [];
  var waiting = Object.create(null);

  var B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  var B64_DEC = new Int8Array(128);
  for (var bi = 0; bi < 128; bi++) B64_DEC[bi] = -1;
  for (var bj = 0; bj < B64.length; bj++) B64_DEC[B64.charCodeAt(bj)] = bj;

  function encodeB64(bytes, start, end) {
    var parts = [];
    var i = start;
    for (; i + 2 < end; i += 3) {
      var n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
      parts.push(B64[(n >>> 18) & 63], B64[(n >>> 12) & 63], B64[(n >>> 6) & 63], B64[n & 63]);
    }
    if (i < end) {
      var a = bytes[i];
      var b = i + 1 < end ? bytes[i + 1] : 0;
      var m = (a << 16) | (b << 8);
      parts.push(B64[(m >>> 18) & 63], B64[(m >>> 12) & 63], i + 1 < end ? B64[(m >>> 6) & 63] : "=", "=");
    }
    return parts.join("");
  }

  function decodeB64(text, maxBytes) {
    if (typeof text !== "string") return null;
    var len = text.length;
    if (len === 0) return new Uint8Array(0);
    if (len % 4 !== 0) return null;
    var pad = 0;
    if (text.charCodeAt(len - 1) === 61) pad++;
    if (text.charCodeAt(len - 2) === 61) pad++;
    var outLen = (len / 4) * 3 - pad;
    if (outLen > maxBytes) return null;
    var out = new Uint8Array(outLen);
    var pos = 0;
    var fullEnd = pad > 0 ? len - 4 : len;
    for (var i = 0; i < fullEnd; i += 4) {
      var c0 = text.charCodeAt(i), c1 = text.charCodeAt(i + 1), c2 = text.charCodeAt(i + 2), c3 = text.charCodeAt(i + 3);
      if (c0 >= 128 || c1 >= 128 || c2 >= 128 || c3 >= 128) return null;
      var v0 = B64_DEC[c0], v1 = B64_DEC[c1], v2 = B64_DEC[c2], v3 = B64_DEC[c3];
      if ((v0 | v1 | v2 | v3) < 0) return null;
      var n = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
      out[pos++] = (n >>> 16) & 0xff;
      out[pos++] = (n >>> 8) & 0xff;
      out[pos++] = n & 0xff;
    }
    if (pad > 0) {
      var p0 = text.charCodeAt(fullEnd), p1 = text.charCodeAt(fullEnd + 1);
      if (p0 >= 128 || p1 >= 128) return null;
      var u0 = B64_DEC[p0], u1 = B64_DEC[p1];
      if ((u0 | u1) < 0) return null;
      if (pad === 2) {
        if ((u1 & 0x0f) !== 0) return null;
        out[pos++] = (u0 << 2) | (u1 >>> 4);
      } else {
        var p2 = text.charCodeAt(fullEnd + 2);
        if (p2 >= 128) return null;
        var u2 = B64_DEC[p2];
        if (u2 < 0 || (u2 & 0x03) !== 0) return null;
        var k = (u0 << 18) | (u1 << 12) | (u2 << 6);
        out[pos++] = (k >>> 16) & 0xff;
        out[pos++] = (k >>> 8) & 0xff;
      }
    }
    return out;
  }

  function isPlain(v) {
    if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
    var p = Object.getPrototypeOf(v);
    return p === Object.prototype || p === null;
  }

  function send(m) { try { P.postMessage(m, "*"); } catch (_) {} }
  function newId() {
    var b = new Uint8Array(8);
    W.crypto.getRandomValues(b);
    var s = "";
    for (var i = 0; i < b.length; i++) s += (b[i] < 16 ? "0" : "") + b[i].toString(16);
    return s;
  }
  function errorOf(e) {
    if (!e || typeof e !== "object" || CODES.indexOf(e.code) === -1 || typeof e.message !== "string") return E_UNAVAILABLE;
    var o = { code: e.code, message: e.message };
    var f = EXTRA[e.code];
    if (f && hasOwn.call(e, f)) o[f] = e[f];
    return Object.freeze(o);
  }
  function dropWaiting(id) {
    var w = waiting[id];
    if (!w) return null;
    delete waiting[id];
    W.clearTimeout(w.timer);
    w.bytes = null;
    w.buf = null;
    return w;
  }
  function close() {
    state = "closed";
    queue = [];
    for (var id in waiting) {
      var w = dropWaiting(id);
      if (w) w.reject(E_UNAVAILABLE);
    }
  }
  function hasCtrl(s) {
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) return true;
    }
    return false;
  }
  function validFileName(name) {
    if (typeof name !== "string" || name.length < 1 || name.length > 255) return false;
    if (name.trim().length === 0 || LONE.test(name) || hasCtrl(name) || FILE_NAME_BAD.test(name)) return false;
    if (name === "." || name === ".." || name.indexOf("..") !== -1) return false;
    return true;
  }
  function callFileAdd(params, resolve, reject) {
    if (!isPlain(params)) { reject(E_INVALID); return; }
    var keys = Object.keys(params);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (k !== "name" && k !== "media_type" && k !== "data") { reject(E_INVALID); return; }
    }
    if (!hasOwn.call(params, "name") || !hasOwn.call(params, "data")) { reject(E_INVALID); return; }
    var name = params.name;
    if (!validFileName(name)) { reject(E_INVALID); return; }
    var hasMediaType = hasOwn.call(params, "media_type") && params.media_type !== undefined;
    var mediaType;
    if (hasMediaType) {
      mediaType = params.media_type;
      if (typeof mediaType !== "string" || !HEADER_SAFE_ASCII.test(mediaType)) {
        reject(E_INVALID);
        return;
      }
    }
    var raw = params.data;
    var bytes;
    if (ArrayBuffer.isView(raw) && toStr.call(raw) === "[object Uint8Array]") {
      if (raw.byteLength > FILE_MAX) { reject(E_TOO_LARGE); return; }
      bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength).slice();
    } else if (typeof raw === "string") {
      if (raw.length % 4 !== 0) { reject(E_INVALID); return; }
      var pad = 0;
      if (raw.length > 0 && raw.charCodeAt(raw.length - 1) === 61) pad++;
      if (raw.length > 1 && raw.charCodeAt(raw.length - 2) === 61) pad++;
      var decodedLen = raw.length === 0 ? 0 : (raw.length / 4) * 3 - pad;
      if (decodedLen > FILE_MAX) {
        reject(/^[A-Za-z0-9+/]*={0,2}$/.test(raw) ? E_TOO_LARGE : E_INVALID);
        return;
      }
      bytes = decodeB64(raw, FILE_MAX);
      if (!bytes) { reject(E_INVALID); return; }
    } else {
      reject(E_INVALID);
      return;
    }
    var id = newId();
    while (id in waiting) id = newId();
    var size = bytes.byteLength;
    var chunks = size === 0 ? 0 : Math.ceil(size / CHUNK_BYTES);
    var startObj = hasMediaType
      ? { hub: "file_add_start", v: V, id: id, name: name, media_type: mediaType, size: size, chunks: chunks }
      : { hub: "file_add_start", v: V, id: id, name: name, size: size, chunks: chunks };
    var startMsg;
    try { startMsg = JSON.stringify(startObj); } catch (_) { reject(E_INVALID); return; }
    if (typeof startMsg !== "string" || startMsg.length > MAX) { reject(E_TOO_LARGE); return; }
    var w = { kind: "file_add", resolve: resolve, reject: reject, timer: 0, bytes: bytes, buf: null, chunks: chunks, ready: false };
    w.timer = W.setTimeout(function () {
      if (waiting[id] !== w) return;
      dropWaiting(id);
      reject(E_UNAVAILABLE);
    }, ${BRIDGE_PAGE_TIMEOUT_MS});
    waiting[id] = w;
    if (state === "open") send(startMsg); else queue.push({ id: id, msg: startMsg });
  }
  function call(method, params) {
    return new Promise(function (resolve, reject) {
      if (state === "closed") { reject(E_UNAVAILABLE); return; }
      if (method === "files.add") { callFileAdd(params, resolve, reject); return; }
      var id = newId();
      while (id in waiting) id = newId();
      var msg;
      try { msg = JSON.stringify({ hub: "call", v: V, id: id, method: method, params: params }); }
      catch (_) { reject(E_INVALID); return; }
      if (typeof msg !== "string") { reject(E_INVALID); return; }
      if (msg.length > MAX) { reject(E_TOO_LARGE); return; }
      if (!parseCall(msg)) { reject(E_INVALID); return; }
      var w = { kind: method === "files.get" ? "file_get" : "json", resolve: resolve, reject: reject, timer: 0, bytes: null, buf: null };
      w.timer = W.setTimeout(function () {
        if (waiting[id] !== w) return;
        dropWaiting(id);
        reject(E_UNAVAILABLE);
      }, ${BRIDGE_PAGE_TIMEOUT_MS});
      waiting[id] = w;
      if (state === "open") send(msg); else queue.push({ id: id, msg: msg });
    });
  }

  W.addEventListener("message", function (e) {
    var d = e.data;
    if (on("type") && typeof d !== "string") return;
    if (on("length") && d.length > MAX) return;
    if (on("source") && e.source !== P) return;
    if (on("origin") && e.origin !== ORIGIN) return;
    var m;
    try { m = JSON.parse(d); } catch (_) { return; }
    if (!m || typeof m !== "object" || m.v !== V) return;
    if (m.hub === "open") {
      if (state !== "waiting") return;
      state = "open";
      W.clearTimeout(openTimer);
      var q = queue;
      queue = [];
      for (var i = 0; i < q.length; i++) if (q[i].id in waiting) send(q[i].msg);
      return;
    }
    if (m.hub === "file_add_ready") {
      if (typeof m.id !== "string" || !(m.id in waiting)) return;
      var wa = waiting[m.id];
      if (!wa || wa.kind !== "file_add" || wa.ready) return;
      wa.ready = true;
      var src = wa.bytes;
      wa.bytes = null;
      if (src) {
        for (var seq = 0; seq < wa.chunks; seq++) {
          var s0 = seq * CHUNK_BYTES;
          var s1 = s0 + CHUNK_BYTES;
          if (s1 > src.byteLength) s1 = src.byteLength;
          send(JSON.stringify({ hub: "file_add_chunk", v: V, id: m.id, seq: seq, data: encodeB64(src, s0, s1) }));
        }
      }
      return;
    }
    if (m.hub === "file_get_start") {
      if (typeof m.id !== "string" || !(m.id in waiting)) return;
      var wg = waiting[m.id];
      if (!wg || wg.kind !== "file_get" || wg.started) return;
      var f = m.file;
      var okMeta = m.ok === true && isPlain(f)
        && typeof f.id === "string" && typeof f.name === "string" && typeof f.media_type === "string"
        && typeof f.size === "number" && Number.isSafeInteger(f.size) && f.size >= 0 && f.size <= FILE_MAX
        && typeof m.chunks === "number" && Number.isSafeInteger(m.chunks)
        && m.chunks === (f.size === 0 ? 0 : Math.ceil(f.size / CHUNK_BYTES));
      if (!okMeta) {
        dropWaiting(m.id);
        wg.reject(E_UNAVAILABLE);
        return;
      }
      if (m.chunks === 0) {
        dropWaiting(m.id);
        wg.resolve({ id: f.id, name: f.name, media_type: f.media_type, size: 0, data: new Uint8Array(0) });
        return;
      }
      wg.started = true;
      wg.file = { id: f.id, name: f.name, media_type: f.media_type, size: f.size };
      wg.chunks = m.chunks;
      wg.nextSeq = 0;
      wg.offset = 0;
      wg.buf = new Uint8Array(f.size);
      return;
    }
    if (m.hub === "file_get_chunk") {
      if (typeof m.id !== "string" || !(m.id in waiting)) return;
      var wc = waiting[m.id];
      if (!wc || wc.kind !== "file_get" || !wc.started || !wc.buf) return;
      if (m.seq !== wc.nextSeq || typeof m.data !== "string") {
        dropWaiting(m.id);
        wc.reject(E_UNAVAILABLE);
        return;
      }
      var decoded = decodeB64(m.data, CHUNK_BYTES);
      if (!decoded || wc.offset + decoded.byteLength > wc.file.size) {
        dropWaiting(m.id);
        wc.reject(E_UNAVAILABLE);
        return;
      }
      wc.buf.set(decoded, wc.offset);
      wc.offset += decoded.byteLength;
      wc.nextSeq++;
      if (wc.nextSeq === wc.chunks) {
        var finalBuf = wc.buf;
        var finalFile = wc.file;
        var finalOffset = wc.offset;
        dropWaiting(m.id);
        if (finalOffset !== finalFile.size) {
          wc.reject(E_UNAVAILABLE);
          return;
        }
        wc.resolve({ id: finalFile.id, name: finalFile.name, media_type: finalFile.media_type, size: finalFile.size, data: finalBuf });
      }
      return;
    }
    if (m.hub !== "result" || typeof m.id !== "string" || !(m.id in waiting)) return;
    var w = dropWaiting(m.id);
    if (!w) return;
    if (w.kind === "file_get") {
      if (m.ok === false) w.reject(errorOf(m.error));
      else w.reject(E_UNAVAILABLE);
      return;
    }
    if (m.ok === true && hasOwn.call(m, "result")) w.resolve(m.result);
    else if (m.ok === false) w.reject(errorOf(m.error));
    else w.reject(E_UNAVAILABLE);
  });

  var hub = Object.freeze({ capabilities: Object.freeze(CAPS.slice()), call: call });
  try { Object.defineProperty(W, "hub", { value: hub, writable: false, configurable: false, enumerable: true }); } catch (_) {}
  var openTimer = W.setTimeout(function () { if (state === "waiting") close(); }, ${BRIDGE_OPEN_TIMEOUT_MS});
  send(HELLO);
})();`;
}
