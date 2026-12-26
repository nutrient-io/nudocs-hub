// Browser entry (`@artifact-hub/sandbox/client`). No Node APIs and no dependencies.
//
// mountArtifact creates the shim iframe on the artifact's content origin, waits for the
// shim's `ready` (origin AND source checked, nonce matched), then posts the prepared HTML
// to it with targetOrigin = the content origin. The app page fetches that HTML from its own
// API after the access check; it never travels through a URL. Given a `bridge`, and a shim
// whose `ready` speaks this protocol version, the mount also has the bridge's broker.

// The bridge's wire contract, for the app page (step 4: the relay).
export {
  BRIDGE_ANSWER_MAX_BYTES,
  BRIDGE_BROKER_BUSY,
  BRIDGE_BROKER_DEADLINE_MS,
  BRIDGE_BROKER_MAX_FILE_IN_FLIGHT,
  BRIDGE_BROKER_MAX_IN_FLIGHT,
  BRIDGE_ERROR_CODES,
  BRIDGE_ERROR_STATUS,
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
  type BridgeCall,
  type BridgeErrorBody,
  type BridgeErrorCode,
  type BridgeFileAddReady,
  type BridgeFileAddStart,
  type BridgeFileChunk,
  type BridgeFileDownloadAnswer,
  type BridgeFileGetStart,
  type BridgeFileMeta,
  type BridgeHttpAnswer,
  type BridgeHubErrorCode,
  type BridgeLimit,
  bridgeErrorBody,
  bridgeFileAddChunkMessage,
  bridgeFileAddReadyMessage,
  bridgeFileAddStartMessage,
  bridgeFileGetChunkMessage,
  bridgeFileGetStartMessage,
  decodeBase64Strict,
  decodeBridgeAnswer,
  encodeBase64,
  encodeBridgeAnswer,
  expectedFileChunks,
  isHeaderSafeMediaType,
  isSafeBridgeFileId,
  parseBridgeCall,
  parseBridgeFileAddChunk,
  parseBridgeFileAddReady,
  parseBridgeFileAddStart,
  parseBridgeFileGetChunk,
  parseBridgeFileGetStart,
  utf8Length,
} from "./bridge-protocol.js";

import {
  BRIDGE_BROKER_BUSY,
  BRIDGE_BROKER_DEADLINE_MS,
  BRIDGE_BROKER_MAX_FILE_IN_FLIGHT,
  BRIDGE_BROKER_MAX_IN_FLIGHT,
  BRIDGE_FILE_CHUNK_BYTES,
  BRIDGE_FILE_MAX_BYTES,
  BRIDGE_MESSAGE_MAX_CHARS,
  BRIDGE_OPEN_MESSAGE,
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_UNAVAILABLE,
  type BridgeFileDownloadAnswer,
  type BridgeHttpAnswer,
  bridgeErrorBody,
  bridgeFileAddReadyMessage,
  bridgeFileGetChunkMessage,
  bridgeFileGetStartMessage,
  bridgeResultMessage,
  decodeBase64Strict,
  decodeBridgeAnswer,
  encodeBase64,
  expectedFileChunks,
  isBridgeHello,
  isSafeBridgeFileId,
  parseBridgeCall,
  parseBridgeFileAddChunk,
  parseBridgeFileAddStart,
} from "./bridge-protocol.js";
import {
  COMMENT_CHANNEL,
  type CommentCommand,
  type CommentEvent,
  decodeCommentEvent,
  LINK_ACTIVATION_PREFIX,
  MAX_COMMENT_EVENT_CHARS,
  MAX_COMMENT_REQUEST_CHARS,
} from "./comment-protocol.js";

export type {
  CommentAnchor,
  CommentEvent,
  CommentPoint,
  HtmlCommentAnchor,
  PassageRange,
  TextCommentAnchor,
  TextQuote,
} from "./comment-protocol.js";

export type RenderMode = "static" | "interactive";

/** The broker's checks of a bridge message, by name, for the isolation suite's controls. */
export type BrokerCheck = "type" | "length" | "origin" | "source" | "nonce" | "version" | "decoder";

export interface BridgeFilesTransport {
  add(
    input: { name: string; mediaType?: string; data: Uint8Array },
    signal: AbortSignal,
  ): Promise<BridgeHttpAnswer>;
  get(fileId: string, signal: AbortSignal): Promise<BridgeFileDownloadAnswer>;
}

export interface MountOptions {
  contentOrigin: string;
  mode: RenderMode;
  /** The output of prepareArtifactHtml for the same mode. */
  html: string;
  /** The prepared HTML includes the comment geometry helper. */
  commentAnchors?: boolean;
  /** Milliseconds to wait for the shim before giving up. Default 10 000. */
  timeoutMs?: number;
  onRendered?: () => void;
  onError?: (error: Error) => void;
  /**
   * The way to the hub for this mount's bridge calls: sends `message` unchanged and resolves
   * with the hub's answer (the web app's api.bridge). Without it the mount has no broker.
   */
  bridge?: (message: string, signal: AbortSignal) => Promise<BridgeHttpAnswer>;
  /** Maximum file upload size in bytes admitted by the hub (clamped to BRIDGE_FILE_MAX_BYTES). */
  maxFileBytes?: number;
  /** The way to the hub for chunked `files.add` and `files.get` transfers (protocol v2). */
  bridgeFiles?: BridgeFilesTransport;
  /**
   * UNSAFE, isolation suite only (negative controls): skip the handshake's event.source check;
   * take named checks out of the broker.
   */
  unsafeTestOverrides?: { noSourceCheck?: boolean; bridgeChecksOff?: readonly BrokerCheck[] };
}

export interface MountedArtifact {
  /** Resolves when the shim reports it rendered; rejects on timeout or destroy. */
  rendered: Promise<void>;
  iframe: HTMLIFrameElement;
  comments?: CommentTransport;
  destroy(): void;
}

export interface CommentTransport {
  send(command: CommentCommand): void;
  subscribe(listener: (event: CommentEvent) => void): () => void;
}

export class MountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MountError";
  }
}

function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function mountArtifact(container: Element, options: MountOptions): MountedArtifact {
  const contentOrigin = new URL(options.contentOrigin).origin;
  if (options.mode !== "static" && options.mode !== "interactive")
    throw new MountError("unknown render mode");
  const sourceCheck = !options.unsafeTestOverrides?.noSourceCheck;
  const off = new Set<BrokerCheck>(options.unsafeTestOverrides?.bridgeChecksOff ?? []);
  const nonce = newNonce();
  const iframe = document.createElement("iframe");
  iframe.id = "shim-frame";
  iframe.title = "Artifact";
  iframe.setAttribute("referrerpolicy", "no-referrer");
  iframe.setAttribute("allow", "");
  iframe.src = `${contentOrigin}/__shim/${options.mode}#${nonce}`;

  let state: "waiting" | "posted" | "rendered" | "done" = "waiting";
  let commentsReady = false;
  const commentListeners = new Set<(event: CommentEvent) => void>();
  const comments: CommentTransport | undefined = options.commentAnchors
    ? {
        send(command) {
          if (!commentsReady || state !== "rendered") return;
          const data = JSON.stringify(command);
          if (data.length <= MAX_COMMENT_REQUEST_CHARS) {
            iframe.contentWindow?.postMessage({ type: COMMENT_CHANNEL, nonce, data }, contentOrigin);
          }
        },
        subscribe(listener) {
          commentListeners.add(listener);
          if (commentsReady) listener({ kind: "ready" });
          return () => {
            commentListeners.delete(listener);
          };
        },
      }
    : undefined;
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const rendered = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  rendered.catch(() => {});

  const fail = (e: Error) => {
    if (state === "rendered" || state === "done") return;
    state = "done";
    cleanup();
    reject(e);
    options.onError?.(e);
  };

  // ---- the broker (docs/ARCHITECTURE.md, Milestone 6, "The wire") -----------------------------------
  // A mount has one only when it was given `bridge` and its shim's `ready` carries this
  // protocol's number. Its count in flight is the app page's own and no limit of the hub's.
  const bridge = options.bridge;
  const bridgeFiles = options.bridgeFiles;
  const maxFileBytes =
    typeof options.maxFileBytes === "number" &&
    Number.isSafeInteger(options.maxFileBytes) &&
    options.maxFileBytes >= 0
      ? Math.min(options.maxFileBytes, BRIDGE_FILE_MAX_BYTES)
      : BRIDGE_FILE_MAX_BYTES;
  let broker = false;
  let destroyed = false;
  const prefix = `${nonce}\n`;
  interface Pending {
    controller: AbortController;
    settle(answer: BridgeHttpAnswer): void;
    finishWithoutResult(): boolean;
  }
  interface PendingFileAdd {
    id: string;
    name: string;
    mediaType?: string;
    size: number;
    chunks: number;
    nextSeq: number;
    offset: number;
    buf: Uint8Array | null;
    pending: Pending;
  }
  const pending = new Set<Pending>();
  const fileAdds = new Map<string, PendingFileAdd>();
  let fileInFlight = 0;
  const unavailable: BridgeHttpAnswer = { ok: false, error: BRIDGE_UNAVAILABLE };
  const invalidParams: BridgeHttpAnswer = { ok: false, error: bridgeErrorBody("invalid_params") };
  const tooLarge: BridgeHttpAnswer = { ok: false, error: bridgeErrorBody("too_large") };

  const postToShim = (message: string) => {
    try {
      iframe.contentWindow?.postMessage(prefix + message, contentOrigin);
    } catch {}
  };
  const answer = (id: string, a: BridgeHttpAnswer) => {
    let m: string;
    try {
      m = bridgeResultMessage(id, a);
    } catch {
      m = bridgeResultMessage(id, unavailable);
    }
    if (m.length > BRIDGE_MESSAGE_MAX_CHARS) m = bridgeResultMessage(id, unavailable);
    postToShim(m);
  };

  const startPending = (id: string, onCleanup?: () => void): Pending => {
    const controller = new AbortController();
    let done = false;
    const finish = (): boolean => {
      if (done) return false;
      done = true;
      clearTimeout(timer);
      pending.delete(p);
      onCleanup?.();
      return true;
    };
    const p: Pending = {
      controller,
      finishWithoutResult: finish,
      settle(a) {
        if (!finish()) return;
        answer(id, a);
      },
    };
    pending.add(p);
    const timer = setTimeout(() => {
      controller.abort();
      p.settle(unavailable);
    }, BRIDGE_BROKER_DEADLINE_MS);
    return p;
  };

  const dispatchFileAdd = (p: Pending, input: { name: string; mediaType?: string; data: Uint8Array }) => {
    if (!bridgeFiles) {
      p.settle(unavailable);
      return;
    }
    let sent: Promise<BridgeHttpAnswer>;
    try {
      sent = Promise.resolve(bridgeFiles.add(input, p.controller.signal));
    } catch {
      p.settle(unavailable);
      return;
    }
    sent.then(
      (v) => p.settle(off.has("decoder") ? (v as BridgeHttpAnswer) : decodeBridgeAnswer(v)),
      () => p.settle(unavailable),
    );
  };

  // shim to app page: a string; at most the cap plus 33; the content origin; this mount's shim
  // frame; this mount's nonce and a line feed; a broker, and not destroyed. Then it parses.
  const onBridgeMessage = (e: MessageEvent, data: unknown) => {
    const d = data as string;
    if (!off.has("type") && typeof d !== "string") return;
    if (!off.has("length") && d.length > BRIDGE_MESSAGE_MAX_CHARS + prefix.length) return;
    if (!off.has("origin") && e.origin !== contentOrigin) return;
    if (!off.has("source") && e.source !== iframe.contentWindow) return;
    if (!off.has("nonce") && d.slice(0, prefix.length) !== prefix) return;
    if (!broker || destroyed || !bridge) return;
    const message = d.slice(prefix.length);
    if (isBridgeHello(message)) {
      postToShim(BRIDGE_OPEN_MESSAGE);
      return;
    }

    const addStart = parseBridgeFileAddStart(message);
    if (addStart) {
      if (!bridgeFiles) {
        answer(addStart.id, unavailable);
        return;
      }
      if (fileAdds.has(addStart.id)) return;
      if (addStart.size > maxFileBytes) {
        answer(addStart.id, tooLarge);
        return;
      }
      if (pending.size >= BRIDGE_BROKER_MAX_IN_FLIGHT || fileInFlight >= BRIDGE_BROKER_MAX_FILE_IN_FLIGHT) {
        answer(addStart.id, { ok: false, error: BRIDGE_BROKER_BUSY });
        return;
      }
      fileInFlight++;
      const entry: PendingFileAdd = {
        id: addStart.id,
        name: addStart.name,
        ...(addStart.mediaType !== undefined ? { mediaType: addStart.mediaType } : {}),
        size: addStart.size,
        chunks: addStart.chunks,
        nextSeq: 0,
        offset: 0,
        buf: null,
        pending: null as unknown as Pending,
      };
      const p = startPending(addStart.id, () => {
        fileInFlight--;
        fileAdds.delete(addStart.id);
        entry.buf = null;
      });
      entry.pending = p;
      if (addStart.chunks === 0) {
        postToShim(bridgeFileAddReadyMessage(addStart.id));
        dispatchFileAdd(p, {
          name: addStart.name,
          ...(addStart.mediaType !== undefined ? { mediaType: addStart.mediaType } : {}),
          data: new Uint8Array(0),
        });
        return;
      }
      entry.buf = new Uint8Array(addStart.size);
      fileAdds.set(addStart.id, entry);
      postToShim(bridgeFileAddReadyMessage(addStart.id));
      return;
    }

    const addChunk = parseBridgeFileAddChunk(message);
    if (addChunk) {
      const entry = fileAdds.get(addChunk.id);
      if (!entry?.buf) return;
      if (addChunk.seq !== entry.nextSeq) {
        entry.pending.settle(invalidParams);
        return;
      }
      const remaining = entry.size - entry.offset;
      const decoded = decodeBase64Strict(addChunk.data, Math.min(BRIDGE_FILE_CHUNK_BYTES, remaining));
      if (!decoded) {
        entry.pending.settle(invalidParams);
        return;
      }
      const isLast = addChunk.seq === entry.chunks - 1;
      if (
        (!isLast && decoded.byteLength !== BRIDGE_FILE_CHUNK_BYTES) ||
        (isLast && decoded.byteLength !== remaining)
      ) {
        entry.pending.settle(invalidParams);
        return;
      }
      entry.buf.set(decoded, entry.offset);
      entry.offset += decoded.byteLength;
      entry.nextSeq++;
      if (entry.nextSeq === entry.chunks) {
        const bytes = entry.buf;
        entry.buf = null;
        fileAdds.delete(entry.id);
        dispatchFileAdd(entry.pending, {
          name: entry.name,
          ...(entry.mediaType !== undefined ? { mediaType: entry.mediaType } : {}),
          data: bytes,
        });
      }
      return;
    }

    const call = parseBridgeCall(message);
    if (!call) return;

    if (call.method === "files.get") {
      if (!bridgeFiles) {
        answer(call.id, unavailable);
        return;
      }
      const keys = Object.keys(call.params);
      const fileId = call.params.id;
      if (keys.length !== 1 || keys[0] !== "id" || !isSafeBridgeFileId(fileId)) {
        answer(call.id, invalidParams);
        return;
      }
      if (pending.size >= BRIDGE_BROKER_MAX_IN_FLIGHT || fileInFlight >= BRIDGE_BROKER_MAX_FILE_IN_FLIGHT) {
        answer(call.id, { ok: false, error: BRIDGE_BROKER_BUSY });
        return;
      }
      fileInFlight++;
      const p = startPending(call.id, () => {
        fileInFlight--;
      });
      let fetched: Promise<BridgeFileDownloadAnswer>;
      try {
        fetched = Promise.resolve(bridgeFiles.get(fileId, p.controller.signal));
      } catch {
        p.settle(unavailable);
        return;
      }
      fetched.then(
        (res) => {
          if (!res || typeof res !== "object") {
            p.settle(unavailable);
            return;
          }
          if (res.ok === false) {
            p.settle(
              off.has("decoder")
                ? ({ ok: false, error: res.error } as BridgeHttpAnswer)
                : decodeBridgeAnswer({ ok: false, error: res.error }),
            );
            return;
          }
          if (
            res.ok !== true ||
            !res.file ||
            typeof res.file !== "object" ||
            typeof res.file.id !== "string" ||
            typeof res.file.name !== "string" ||
            typeof res.file.media_type !== "string" ||
            typeof res.file.size !== "number" ||
            !Number.isSafeInteger(res.file.size) ||
            res.file.size < 0 ||
            res.file.size > BRIDGE_FILE_MAX_BYTES ||
            !(res.bytes instanceof Uint8Array) ||
            res.bytes.byteLength !== res.file.size
          ) {
            p.settle(unavailable);
            return;
          }
          const chunks = expectedFileChunks(res.file.size);
          let startMsg: string;
          try {
            startMsg = bridgeFileGetStartMessage(call.id, res.file, chunks);
          } catch {
            p.settle(unavailable);
            return;
          }
          if (startMsg.length > BRIDGE_MESSAGE_MAX_CHARS) {
            p.settle(unavailable);
            return;
          }
          if (!p.finishWithoutResult()) return;
          postToShim(startMsg);
          for (let seq = 0; seq < chunks; seq++) {
            const s0 = seq * BRIDGE_FILE_CHUNK_BYTES;
            const s1 = Math.min(res.bytes.byteLength, s0 + BRIDGE_FILE_CHUNK_BYTES);
            postToShim(bridgeFileGetChunkMessage(call.id, seq, encodeBase64(res.bytes.subarray(s0, s1))));
          }
        },
        () => p.settle(unavailable),
      );
      return;
    }

    if (pending.size >= BRIDGE_BROKER_MAX_IN_FLIGHT) {
      answer(call.id, { ok: false, error: BRIDGE_BROKER_BUSY });
      return;
    }
    const p = startPending(call.id);
    let sent: Promise<BridgeHttpAnswer>;
    try {
      sent = Promise.resolve(bridge(message, p.controller.signal));
    } catch {
      p.settle(unavailable);
      return;
    }
    sent.then(
      (v) => p.settle(off.has("decoder") ? (v as BridgeHttpAnswer) : decodeBridgeAnswer(v)),
      () => p.settle(unavailable),
    );
  };

  const onHandshake = (e: MessageEvent, data: unknown) => {
    if (e.origin !== contentOrigin) return;
    if (sourceCheck && e.source !== iframe.contentWindow) return;
    const d = data as { type?: unknown; nonce?: unknown; bridge?: unknown } | null;
    if (!d || d.nonce !== nonce) return;
    if (d.type === "ready" && state === "waiting") {
      state = "posted";
      broker = !!bridge && (off.has("version") || d.bridge === BRIDGE_PROTOCOL_VERSION);
      (e.source as Window).postMessage(
        { type: "render", nonce, html: options.html, ...(comments ? { commentAnchors: true } : {}) },
        contentOrigin,
      );
      return;
    }
    if (d.type === "rendered" && state === "posted") {
      state = "rendered";
      clearTimeout(timer);
      // The broker and the geometry transport listen until destroy.
      if (!broker && !comments) window.removeEventListener("message", onMessage);
      resolve();
      options.onRendered?.();
    }
  };

  const onMessage = (e: MessageEvent) => {
    try {
      // One read of the data, and a dispatch on its type before anything else of the event is
      // read: a string is a bridge message and goes to the broker's checks only (type, length,
      // origin, source, nonce, a live broker); anything else is the handshake's. With the type
      // check taken out (a control) a non-string goes to both. An object reaches the handshake
      // only while it is open (waiting or posted). After render, objects belong to the geometry
      // transport when enabled.
      const data = e.data;
      if (typeof data === "string") onBridgeMessage(e, data);
      else {
        if (state === "waiting" || state === "posted") onHandshake(e, data);
        else if (
          comments &&
          state === "rendered" &&
          e.origin === contentOrigin &&
          e.source === iframe.contentWindow &&
          data?.type === COMMENT_CHANNEL &&
          data.nonce === nonce &&
          typeof data.data === "string"
        ) {
          if (commentsReady && data.data.startsWith(LINK_ACTIVATION_PREFIX)) {
            if (data.data.length > MAX_COMMENT_EVENT_CHARS || !navigator.userActivation.isActive) return;
            const url = new URL(data.data.slice(LINK_ACTIVATION_PREFIX.length), contentOrigin);
            if ((url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password) {
              window.open(url.href, "_blank", "noopener,noreferrer");
            }
            return;
          }
          const event = decodeCommentEvent(data.data);
          if (event?.kind === "ready") {
            if (commentsReady) return;
            commentsReady = true;
          }
          if (event && commentsReady) for (const listener of commentListeners) listener(event);
        }
        if (off.has("type")) onBridgeMessage(e, data);
      }
    } catch {}
  };

  const timer = setTimeout(
    () => fail(new MountError("the sandbox did not respond in time")),
    options.timeoutMs ?? 10_000,
  );
  function cleanup() {
    clearTimeout(timer);
    window.removeEventListener("message", onMessage);
  }

  window.addEventListener("message", onMessage);
  container.appendChild(iframe);

  return {
    rendered,
    iframe,
    comments,
    destroy() {
      fail(new MountError("destroyed"));
      state = "done";
      destroyed = true;
      cleanup();
      commentListeners.clear();
      // Every call in flight is aborted, answered BRIDGE_UNAVAILABLE and its place given back,
      // as the design asks. The frame is removed in the same turn, so the page may never see
      // that answer: it is being destroyed with it, and keeping an untrusted frame alive until it
      // acknowledged would be a new mechanism (review round 1, F3, not followed).
      for (const p of [...pending]) {
        p.controller.abort();
        p.settle(unavailable);
      }
      iframe.remove();
    },
  };
}
