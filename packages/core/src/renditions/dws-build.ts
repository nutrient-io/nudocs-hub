// A rendition producer that asks DWS for Markdown: one POST to the Viewer API's build endpoint
// (`/viewer/build`, DWS spec viewer/public@1.20.0, operation build-document) with the version's
// bytes and the instructions {parts: [{file: "document"}], output: {type: "markdown"}}, as
// multipart/form-data. A live call on 2026-11-26 with the hub's Viewer key answered 200
// `text/markdown` for a small PDF; DOCX and XLSX go the same way (the build endpoint takes Office
// input) but were not tried live. HTML is not sent: the local producer (html-markdown.ts) makes
// it in the hub.
//
// Like the Viewer client (viewerstore/dws.ts), the key comes from the environment through
// `dwsBuildProducerFromEnv`, is passed in explicitly and never enters the hub's config. Every
// error message is built from the status and DWS's own error fields, then redacted, so it never
// holds the key. The answer is untrusted text: it must be UTF-8 Markdown (or plain text) of at
// most `maxOutputBytes`, read with a timeout that covers the whole body.
//
// Every call may be metered against the DWS plan; whether builds are is not known. The hub turns
// this producer on only when DWS_RENDITIONS=1 (apps/hub/src/config.ts).

import { hubUserAgent } from "../user-agent.js";
import { DWS_DEFAULT_API_URL, DwsConfigError, dwsErrorFields } from "../viewerstore/dws.js";
import {
  type RenditionInput,
  type RenditionKind,
  type RenditionOutput,
  type RenditionProducer,
  RenditionProducerError,
  type RenditionProducerErrorKind,
  type RenditionSourceKind,
} from "./types.js";

export const DWS_BUILD_PRODUCER = "dws_viewer_build";
/** Bump when the request changes in a way that changes the output for the same bytes. */
export const DWS_BUILD_PRODUCER_VERSION = "1";
export const DWS_BUILD_PATH = "/viewer/build";
/** Per call, to the end of the answer's body. */
export const DWS_BUILD_TIMEOUT_MS = 120_000;
/** The longest answer kept: 8 MiB of Markdown. */
export const DWS_BUILD_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

const MARKDOWN_SOURCE_KINDS: readonly RenditionSourceKind[] = ["pdf", "docx", "xlsx"];
const PDF_SOURCE_KINDS: readonly RenditionSourceKind[] = ["html", "docx", "xlsx"];
const COVER_SOURCE_KINDS: readonly RenditionSourceKind[] = ["html", "pdf", "docx", "xlsx"];
const PART_MEDIA_TYPES: Record<string, string> = {
  html: "text/html",
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};
const FILE_NAMES: Record<string, string> = {
  html: "index.html",
  pdf: "document.pdf",
  docx: "document.docx",
  xlsx: "document.xlsx",
};
const QUOTA_WORDS = /quota|limit|exceed|plan|credit/i;
const MAX_DETAIL = 200;
const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PDF_MAGIC = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]); // "%PDF-"
export const DWS_COVER_DEFAULT_WIDTH = 800;

/** Supported wait-until triggers for Document Engine HTML rendering controls. */
export const HTML_WAIT_UNTIL_VALUES = ["load", "domcontentloaded", "networkidle0", "networkidle2"] as const;
export type HtmlWaitUntil = (typeof HTML_WAIT_UNTIL_VALUES)[number];

/** Opt-in wait controls forwarded on HTML parts when DWS_HTML_WAIT_CONTROLS=1. */
export interface HtmlWaitControls {
  waitUntil?: HtmlWaitUntil;
  /** Additional delay in milliseconds after the load event (0–30000). */
  waitMs?: number;
  /** Optional CSS selector to wait for before snapshotting. */
  waitForSelector?: string;
}

export interface DwsBuildProducerOptions {
  /** The DWS Viewer API key (DWS_API_KEY). */
  apiKey: string;
  /** Default https://api.nutrient.io. Tests point it at a fake DWS. */
  baseUrl?: string;
  /** Default DWS_BUILD_TIMEOUT_MS. Must stay below the rendition lease (services/renditions.ts). */
  timeoutMs?: number;
  /** Default DWS_BUILD_MAX_OUTPUT_BYTES. */
  maxOutputBytes?: number;
  /** Test seam. */
  fetch?: typeof fetch;
  /** Optional HTML wait controls forwarded on HTML -> PDF/cover builds. */
  htmlWaitControls?: HtmlWaitControls;
}

function normalizeHtmlWaitControls(controls: HtmlWaitControls | undefined): HtmlWaitControls | undefined {
  if (!controls) return undefined;
  const out: HtmlWaitControls = {};
  if (controls.waitUntil !== undefined) {
    if (!HTML_WAIT_UNTIL_VALUES.includes(controls.waitUntil)) {
      throw new TypeError(`DwsBuildProducer: unsupported waitUntil ${String(controls.waitUntil)}`);
    }
    out.waitUntil = controls.waitUntil;
  }
  if (controls.waitMs !== undefined) {
    if (!Number.isSafeInteger(controls.waitMs) || controls.waitMs < 0 || controls.waitMs > 30_000) {
      throw new TypeError("DwsBuildProducer: waitMs must be an integer between 0 and 30000");
    }
    out.waitMs = controls.waitMs;
  }
  if (controls.waitForSelector !== undefined) {
    const trimmed = controls.waitForSelector.trim();
    if (trimmed.length === 0 || trimmed.length > 200) {
      throw new TypeError("DwsBuildProducer: waitForSelector must be 1–200 characters");
    }
    out.waitForSelector = trimmed;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function hasPrefix(bytes: Uint8Array, prefix: Uint8Array): boolean {
  if (bytes.byteLength < prefix.byteLength) return false;
  for (let i = 0; i < prefix.byteLength; i++) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

export class DwsBuildProducer implements RenditionProducer {
  readonly producer = DWS_BUILD_PRODUCER;
  readonly producerVersion: string;
  /** The bytes go to DWS: the store audits the attempt before the call. */
  readonly external = true;
  readonly baseUrl: string;
  readonly htmlWaitControls: HtmlWaitControls | undefined;
  readonly #apiKey: string;
  readonly #timeoutMs: number;
  readonly #maxOutputBytes: number;
  readonly #fetch: typeof fetch;

  constructor(options: DwsBuildProducerOptions) {
    if (typeof options.apiKey !== "string" || options.apiKey.trim() === "") {
      throw new TypeError("DwsBuildProducer: missing apiKey");
    }
    let base: URL;
    try {
      base = new URL(options.baseUrl ?? DWS_DEFAULT_API_URL);
    } catch {
      throw new TypeError("DwsBuildProducer: baseUrl is not a URL");
    }
    if (base.protocol !== "https:" && base.protocol !== "http:") {
      throw new TypeError("DwsBuildProducer: baseUrl must be http(s)");
    }
    this.baseUrl = base.origin;
    this.htmlWaitControls = normalizeHtmlWaitControls(options.htmlWaitControls);
    this.producerVersion = this.htmlWaitControls
      ? `${DWS_BUILD_PRODUCER_VERSION}-wait`
      : DWS_BUILD_PRODUCER_VERSION;
    this.#apiKey = options.apiKey.trim();
    this.#timeoutMs = options.timeoutMs ?? DWS_BUILD_TIMEOUT_MS;
    this.#maxOutputBytes = options.maxOutputBytes ?? DWS_BUILD_MAX_OUTPUT_BYTES;
    this.#fetch = options.fetch ?? fetch;
    for (const [name, n] of [
      ["timeoutMs", this.#timeoutMs],
      ["maxOutputBytes", this.#maxOutputBytes],
    ] as const) {
      if (!Number.isSafeInteger(n) || n < 1)
        throw new TypeError(`DwsBuildProducer: ${name} must be a positive integer`);
    }
  }

  supports(itemKind: RenditionSourceKind, kind: RenditionKind): boolean {
    if (kind === "markdown") return MARKDOWN_SOURCE_KINDS.includes(itemKind);
    if (kind === "pdf") return PDF_SOURCE_KINDS.includes(itemKind);
    if (kind === "cover") return COVER_SOURCE_KINDS.includes(itemKind);
    return false;
  }

  #buildInstructions(itemKind: RenditionSourceKind, kind: RenditionKind): Record<string, unknown> {
    const part: Record<string, unknown> = itemKind === "html" ? { html: "document" } : { file: "document" };
    if (itemKind === "html" && this.htmlWaitControls) {
      const wait: Record<string, unknown> = {};
      if (this.htmlWaitControls.waitUntil) wait.until = this.htmlWaitControls.waitUntil;
      if (this.htmlWaitControls.waitMs !== undefined) wait.delay_ms = this.htmlWaitControls.waitMs;
      if (this.htmlWaitControls.waitForSelector) wait.selector = this.htmlWaitControls.waitForSelector;
      part.wait = wait;
    }
    if (kind === "cover" && itemKind !== "html") {
      part.pages = { start: 0, end: 0 };
    }
    const output =
      kind === "markdown"
        ? { type: "markdown" }
        : kind === "pdf"
          ? { type: "pdf" }
          : { type: "image", format: "png", width: DWS_COVER_DEFAULT_WIDTH };
    return { parts: [part], output };
  }

  async produce(input: RenditionInput): Promise<RenditionOutput> {
    if (!this.supports(input.itemKind, input.kind)) {
      throw this.#fail("config", null, `DWS build: ${input.kind} from ${input.itemKind} is not supported`);
    }
    const form = new FormData();
    form.append(
      "instructions",
      new Blob([JSON.stringify(this.#buildInstructions(input.itemKind, input.kind))], {
        type: "application/json",
      }),
    );
    form.append(
      "document",
      // The type follows the item's kind (validated at publish), not the blob row, which is shared
      // by every use of the same bytes and keeps its first writer's type.
      new Blob([input.bytes as Uint8Array<ArrayBuffer>], {
        type: PART_MEDIA_TYPES[input.itemKind] ?? input.mediaType,
      }),
      FILE_NAMES[input.itemKind] ?? "document",
    );

    const accept =
      input.kind === "markdown"
        ? "text/markdown, text/plain;q=0.5"
        : input.kind === "pdf"
          ? "application/pdf"
          : "image/png";

    let res: Response;
    // The timeout, and the hub's cancellation (it is stopping) when the store passes one.
    const signal = input.signal
      ? AbortSignal.any([AbortSignal.timeout(this.#timeoutMs), input.signal])
      : AbortSignal.timeout(this.#timeoutMs);
    try {
      res = await this.#fetch(this.baseUrl + DWS_BUILD_PATH, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.#apiKey}`,
          Accept: accept,
          "User-Agent": hubUserAgent(),
        },
        body: form,
        signal,
        redirect: "error",
      });
    } catch (err) {
      throw this.#failed(err);
    }

    if (res.status !== 200) {
      // A body that stalls or breaks is an outage, whatever the status said.
      let error: { bytes: Uint8Array; over: boolean };
      try {
        error = await readLimited(res, 64 * 1024, signal);
      } catch (err) {
        throw this.#failed(err);
      }
      throw this.#httpError(res.status, error.over ? "" : new TextDecoder().decode(error.bytes));
    }
    const type = (res.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    if (input.kind === "markdown") {
      if (type !== "text/markdown" && type !== "text/plain") {
        await res.body?.cancel().catch(() => {});
        throw this.#fail(
          "unavailable",
          200,
          `DWS build: the answer is not Markdown (${type.slice(0, 80) || "no type"})`,
        );
      }
    } else if (input.kind === "pdf") {
      if (type !== "application/pdf") {
        await res.body?.cancel().catch(() => {});
        throw this.#fail(
          "unavailable",
          200,
          `DWS build: the answer is not PDF (${type.slice(0, 80) || "no type"})`,
        );
      }
    } else if (input.kind === "cover") {
      if (type !== "image/png") {
        await res.body?.cancel().catch(() => {});
        throw this.#fail(
          "unavailable",
          200,
          `DWS build: the answer is not PNG (${type.slice(0, 80) || "no type"})`,
        );
      }
    }
    let body: { bytes: Uint8Array; over: boolean };
    try {
      body = await readLimited(res, this.#maxOutputBytes, signal);
    } catch (err) {
      throw this.#failed(err);
    }
    // The same bytes would give the same answer again: a long backoff, not a retry loop.
    if (body.over) {
      throw this.#fail(
        "rejected",
        200,
        `DWS build: the ${input.kind === "markdown" ? "Markdown" : input.kind} is longer than ${this.#maxOutputBytes} bytes`,
      );
    }
    if (input.kind === "markdown") {
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(body.bytes);
      } catch {
        throw this.#fail("unavailable", 200, "DWS build: the answer is not UTF-8");
      }
      return { bytes: body.bytes, mediaType: "text/markdown; charset=utf-8" };
    }
    if (input.kind === "pdf") {
      if (!hasPrefix(body.bytes, PDF_MAGIC)) {
        throw this.#fail("unavailable", 200, "DWS build: the answer is not a valid PDF");
      }
      return { bytes: body.bytes, mediaType: "application/pdf" };
    }
    if (!hasPrefix(body.bytes, PNG_MAGIC)) {
      throw this.#fail("unavailable", 200, "DWS build: the answer is not a valid PNG");
    }
    return { bytes: body.bytes, mediaType: "image/png" };
  }

  /** Removes the key from a text. */
  redact(text: string): string {
    return text.split(this.#apiKey).join("[redacted]");
  }

  #fail(kind: RenditionProducerErrorKind, status: number | null, message: string) {
    return new RenditionProducerError(this.producer, kind, status, this.redact(message));
  }

  #failed(err: unknown) {
    const name = (err as Error)?.name ?? "Error";
    const what =
      name === "TimeoutError" ? `no answer within ${this.#timeoutMs} ms` : `network error (${name})`;
    return this.#fail("unavailable", null, `DWS build failed: ${what}`);
  }

  #httpError(status: number, text: string) {
    // Control characters out (a NUL cannot be stored in last_error), then the key.
    const fields = dwsErrorFields(text)
      .replace(/[\p{Cc}]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
    const detail = this.redact(fields).slice(0, MAX_DETAIL);
    // The status decides first; the error's words only for a 4xx the status leaves open.
    let kind: RenditionProducerErrorKind;
    if (status === 402 || status === 429) kind = "quota";
    else if (status === 401 || status === 403) kind = "auth";
    // A POST to a fixed path: a 404 or 405 means DWS_API_URL or the path is wrong.
    else if (status === 404 || status === 405) kind = "config";
    // Says nothing about these bytes: retried like an outage.
    else if (status === 408 || status === 409 || status === 425) kind = "unavailable";
    // These bytes are too large, or of a type DWS does not take: they will not change.
    else if (status === 413 || status === 415) kind = "rejected";
    else if (status >= 400 && status < 500) kind = QUOTA_WORDS.test(detail) ? "quota" : "rejected";
    // 2xx other than 200 (a 202 would mean an async job, never asked for), 3xx, 5xx.
    else kind = "unavailable";
    return this.#fail(
      kind,
      status,
      `DWS build failed: HTTP ${status} (${kind})${detail ? `: ${detail}` : ""}`,
    );
  }
}

/** Reads at most `max` bytes of the body; `over` when it was longer (the rest is not read). */
async function readLimited(
  res: Response,
  max: number,
  signal: AbortSignal,
): Promise<{ bytes: Uint8Array; over: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) return { bytes: new Uint8Array(0), over: false };
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      if (signal.aborted) throw signal.reason;
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => {});
        return { bytes: new Uint8Array(0), over: true };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return { bytes: out, over: false };
}

/** Builds the producer from DWS_API_KEY and the optional DWS_API_URL, and nothing else. */
export function dwsBuildProducerFromEnv(
  env: Record<string, string | undefined>,
  options: Omit<DwsBuildProducerOptions, "apiKey" | "baseUrl"> = {},
): DwsBuildProducer {
  const key = env.DWS_API_KEY?.trim();
  const url = env.DWS_API_URL?.trim() || undefined;
  const problems: string[] = [];
  if (!key) problems.push("missing DWS_API_KEY");
  if (url !== undefined) {
    try {
      const u = new URL(url);
      if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error();
    } catch {
      problems.push("DWS_API_URL must be an http(s) URL");
    }
  }
  if (problems.length > 0) throw new DwsConfigError(problems);
  return new DwsBuildProducer({ ...options, apiKey: key as string, ...(url ? { baseUrl: url } : {}) });
}
