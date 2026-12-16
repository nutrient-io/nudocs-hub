// The DWS Viewer API driver: uploads and deletes documents (ViewerDocumentStore) and creates
// browser sessions for them. Modelled on the S3 driver (blobstore/s3.ts): the API key comes from
// the environment through `dwsViewerClientFromEnv`, is passed in explicitly and never enters
// the hub's config object; every error message is built from the status and the provider's own
// error fields, then redacted, so it never contains the key, a session token or a fragment of
// either. A session token is returned to the caller (for the one browser that asked for it) and
// is otherwise only remembered as something to redact.

import { hubUserAgent } from "../user-agent.js";
import {
  type ProviderDocument,
  type ProviderListing,
  ViewerProviderError,
  type ViewerProviderErrorKind,
  type WorkingCopyStore,
} from "./types.js";

export const DWS_DEFAULT_API_URL = "https://api.nutrient.io";

/** The environment variables `dwsViewerClientFromEnv` reads, and the only ones. */
export const DWS_ENV_VARS = ["DWS_API_KEY", "DWS_API_URL"] as const;

export interface DwsViewerClientOptions {
  /** A DWS Viewer API key (keys are scoped to one product; a Processor key gets 403). */
  apiKey: string;
  /** Default https://api.nutrient.io. Tests point it at a fake server. */
  baseUrl?: string;
  /** Per request, to response headers and body. Default 60 000 ms. */
  timeoutMs?: number;
  /** Test seam. */
  fetch?: typeof fetch;
  /** Entries asked for per listing page (`page_size`). Default DWS_LIST_PAGE_SIZE. Test seam. */
  listPageSize?: number;
  /** Most listing pages followed before the listing counts as incomplete. Default DWS_LIST_MAX_PAGES. */
  listMaxPages?: number;
}

/**
 * Entries asked for per listing page. DWS's default is 10 (Document Engine source); 100 was
 * answered in full by live DWS on 2026-11-23, so an account within any plan's document limit
 * we know of lists in one call.
 */
export const DWS_LIST_PAGE_SIZE = 100;
/**
 * Most pages one listing follows (5 000 documents at the default page size). Beyond it the
 * listing is incomplete: a provider that keeps handing out cursors must not keep a purge run
 * listing for ever, and a partial listing is never taken for a complete one.
 */
export const DWS_LIST_MAX_PAGES = 50;

/** One entry of `allowed_documents` in a session request. */
export interface DwsAllowedDocument {
  document_id: string;
  permissions: readonly string[];
}

/** The body of `POST /viewer/sessions` the hub sends: one document and an expiry. */
export interface DwsSessionRequest {
  allowed_documents: readonly DwsAllowedDocument[];
  /** Unix seconds. */
  exp: number;
}

export interface DwsSession {
  /** The session token (a JWT) for the browser. Never log or store it. */
  token: string;
  /** From the token's `exp` claim. */
  expiresAt: Date;
  /** The origin of the token's `server_url` claim: the Document Engine the browser will talk to. */
  serverOrigin: string | null;
}

// A DWS document id: the ids seen are 26 upper-case letters and digits.
const DOCUMENT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const JWT_SHAPE = /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g;
const QUOTA_WORDS = /quota|limit|exceed|plan|credit/i;
/** Longest provider message kept in an error. */
const MAX_DETAIL = 200;
/** Tokens remembered for redaction; old ones are dropped first. */
const MAX_REMEMBERED_TOKENS = 1000;

/** The provider name DWS working copies and viewer documents are recorded under. */
export const DWS_VIEWER_PROVIDER = "dws";

export class DwsViewerClient implements WorkingCopyStore {
  readonly provider = DWS_VIEWER_PROVIDER;
  readonly baseUrl: string;
  readonly #apiKey: string;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;
  readonly #listPageSize: number;
  readonly #listMaxPages: number;
  readonly #tokens = new Set<string>();

  constructor(options: DwsViewerClientOptions) {
    if (typeof options.apiKey !== "string" || options.apiKey.trim() === "") {
      throw new TypeError("DwsViewerClient: missing apiKey");
    }
    let base: URL;
    try {
      base = new URL(options.baseUrl ?? DWS_DEFAULT_API_URL);
    } catch {
      throw new TypeError("DwsViewerClient: baseUrl is not a URL");
    }
    if (base.protocol !== "https:" && base.protocol !== "http:") {
      throw new TypeError("DwsViewerClient: baseUrl must be http(s)");
    }
    this.baseUrl = base.origin;
    this.#apiKey = options.apiKey.trim();
    this.#timeoutMs = options.timeoutMs ?? 60_000;
    this.#fetch = options.fetch ?? fetch;
    this.#listPageSize = options.listPageSize ?? DWS_LIST_PAGE_SIZE;
    this.#listMaxPages = options.listMaxPages ?? DWS_LIST_MAX_PAGES;
    for (const [name, n] of [
      ["listPageSize", this.#listPageSize],
      ["listMaxPages", this.#listMaxPages],
    ] as const) {
      if (!Number.isSafeInteger(n) || n < 1) {
        throw new TypeError(`DwsViewerClient: ${name} must be a positive integer`);
      }
    }
  }

  async upload(bytes: Uint8Array, mediaType: string): Promise<string> {
    const r = await this.#call("upload", "POST", "/viewer/documents", {
      body: bytes,
      contentType: mediaType,
    });
    if (r.status !== 200 && r.status !== 201) throw this.#error("upload", r);
    const id = (parseJson(r.text) as { data?: { document_id?: unknown } } | null)?.data?.document_id;
    if (typeof id !== "string" || !DOCUMENT_ID.test(id)) {
      throw new ViewerProviderError(
        "dws",
        "upload",
        "unavailable",
        r.status,
        "DWS upload: no document id in the response",
      );
    }
    return id;
  }

  async delete(externalId: string): Promise<boolean> {
    assertDocumentId(externalId);
    const r = await this.#call("delete", "DELETE", `/viewer/documents/${encodeURIComponent(externalId)}`);
    if (r.status === 200 || r.status === 204) return true;
    if (r.status === 404) return false;
    throw this.#error("delete", r);
  }

  /**
   * The document as a PDF, as Document Engine exports it with its defaults: annotations, form
   * values and comments written in, not flattened (`GET /viewer/documents/{id}/pdf`, which DWS
   * passes to Document Engine's `GET /api/documents/{id}/pdf`). Seen live on 2026-11-23: with the
   * API key it answers 200 `application/pdf`, two exports of an unchanged document are identical,
   * and uploading the export brings its annotations back as annotations.
   */
  async exportPdf(externalId: string, opts: { signal?: AbortSignal } = {}): Promise<Uint8Array> {
    assertDocumentId(externalId);
    const r = await this.#call("export", "GET", `/viewer/documents/${encodeURIComponent(externalId)}/pdf`, {
      binary: true,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (r.status !== 200) throw this.#error("export", r);
    const bytes = r.bytes ?? new Uint8Array();
    if (bytes.byteLength < 5 || Buffer.from(bytes.subarray(0, 5)).toString("latin1") !== "%PDF-") {
      throw new ViewerProviderError("dws", "export", "unavailable", r.status, "DWS export: not a PDF");
    }
    return bytes;
  }

  /**
   * The document's Instant JSON (`GET /viewer/documents/{id}/document.json`): `format`, `pdfId`
   * and, when there are any, `annotations` and form values. Seen live on 2026-11-23 with the API
   * key. Returned as the bytes DWS sent, after checking they are a JSON object.
   */
  async instantJson(externalId: string, opts: { signal?: AbortSignal } = {}): Promise<Uint8Array> {
    assertDocumentId(externalId);
    const r = await this.#call(
      "instant_json",
      "GET",
      `/viewer/documents/${encodeURIComponent(externalId)}/document.json`,
      { binary: true, ...(opts.signal ? { signal: opts.signal } : {}) },
    );
    if (r.status !== 200) throw this.#error("instant_json", r);
    const bytes = r.bytes ?? new Uint8Array();
    const j = parseJson(Buffer.from(bytes).toString("utf8"));
    if (!j || typeof j !== "object" || Array.isArray(j)) {
      throw new ViewerProviderError(
        "dws",
        "instant_json",
        "unavailable",
        r.status,
        "DWS Instant JSON: not a JSON object",
      );
    }
    return bytes;
  }

  /** Creates a session. The returned token goes to one browser and nowhere else. */
  async createSession(request: DwsSessionRequest): Promise<DwsSession> {
    for (const d of request.allowed_documents) assertDocumentId(d.document_id);
    const r = await this.#call("session", "POST", "/viewer/sessions", {
      body: JSON.stringify(request),
      contentType: "application/json",
    });
    if (r.status !== 200 && r.status !== 201) throw this.#error("session", r);
    const token = (parseJson(r.text) as { jwt?: unknown } | null)?.jwt;
    if (typeof token !== "string" || token.split(".").length !== 3) {
      throw new ViewerProviderError(
        "dws",
        "session",
        "unavailable",
        r.status,
        "DWS session: no token in the response",
      );
    }
    this.#remember(token);
    const claims = decodeClaims(token);
    const exp = typeof claims?.exp === "number" ? claims.exp : request.exp;
    return { token, expiresAt: new Date(exp * 1000), serverOrigin: originOf(claims?.server_url) };
  }

  /**
   * The stored documents (`GET /viewer/documents`, one call per page; not metered as far as
   * seen). Seen live on 2026-11-23: each page is `{ data: [{ id, title, created_at }],
   * next_cursor, prev_cursor, document_count }`; `page_size` sets the page's length (default
   * 10); the next page is asked for with `cursor=<next_cursor>` (an opaque string) and the same
   * `page_size`, and the last page has `next_cursor: null`; `document_count` is the total across
   * all pages. Two pages of one document each held both documents, with no overlap.
   *
   * Every page is followed. The answer is incomplete (nothing may be concluded from it)
   * when the pages run past `listMaxPages`, a cursor comes back that was already followed, a
   * document is listed on two pages, `document_count` changes between pages (documents were
   * added or deleted while we listed), or the entries collected are not `document_count`.
   */
  async list(): Promise<ProviderListing> {
    const documents: ProviderDocument[] = [];
    const seen = new Set<string>();
    const followed = new Set<string>();
    let cursor: string | null = null;
    let total: number | null | undefined;
    for (let page = 1; ; page++) {
      if (page > this.#listMaxPages) {
        return {
          complete: false,
          reason: `the listing has more than ${this.#listMaxPages} pages of ${this.#listPageSize}`,
          documents,
        };
      }
      const query = `?page_size=${this.#listPageSize}${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`;
      const r = await this.#call("list", "GET", `/viewer/documents${query}`);
      if (r.status !== 200) throw this.#error("list", r);
      const j = parseJson(r.text) as Record<string, unknown> | unknown[] | null;
      const data = Array.isArray(j)
        ? j
        : Array.isArray((j as { data?: unknown })?.data)
          ? ((j as { data: unknown[] }).data as unknown[])
          : null;
      if (!data)
        throw new ViewerProviderError(
          "dws",
          "list",
          "unavailable",
          200,
          "DWS list: unexpected response shape",
        );
      for (const entry of data) {
        const e = (entry ?? {}) as {
          id?: unknown;
          document_id?: unknown;
          created_at?: unknown;
          createdAt?: unknown;
        };
        const id = typeof e.id === "string" ? e.id : e.document_id;
        if (typeof id !== "string" || !DOCUMENT_ID.test(id)) {
          throw new ViewerProviderError(
            "dws",
            "list",
            "unavailable",
            200,
            "DWS list: an entry without a document id",
          );
        }
        if (seen.has(id)) {
          return { complete: false, reason: `a document is listed twice (page ${page})`, documents };
        }
        seen.add(id);
        const created = typeof e.created_at === "string" ? e.created_at : e.createdAt;
        const at = typeof created === "string" ? new Date(created) : null;
        documents.push({ id, createdAt: at && !Number.isNaN(at.getTime()) ? at : null });
      }
      const meta = Array.isArray(j) ? {} : ((j ?? {}) as { next_cursor?: unknown; document_count?: unknown });
      const count = typeof meta.document_count === "number" ? meta.document_count : null;
      if (total === undefined) total = count;
      else if (count !== total) {
        return {
          complete: false,
          reason: `the document count changed between pages (${total ?? "none"}, then ${count ?? "none"} on page ${page})`,
          documents,
        };
      }
      const next = meta.next_cursor;
      if (next === undefined || next === null) break;
      if (typeof next !== "string" || next === "") {
        throw new ViewerProviderError("dws", "list", "unavailable", 200, "DWS list: unexpected next_cursor");
      }
      if (followed.has(next)) {
        return { complete: false, reason: `the listing's cursor repeated (page ${page})`, documents };
      }
      followed.add(next);
      cursor = next;
    }
    if (total !== null && total !== undefined && total !== documents.length) {
      return {
        complete: false,
        reason: `the listing holds ${documents.length} of ${total} documents`,
        documents,
      };
    }
    return { complete: true, documents };
  }

  /** How many documents the account stores (one listing). Throws if the listing is incomplete. */
  async countDocuments(): Promise<number> {
    const l = await this.list();
    if (!l.complete)
      throw new ViewerProviderError("dws", "list", "unavailable", 200, `DWS list: ${l.reason}`);
    return l.documents.length;
  }

  /** Removes the key, every token this client issued (and their parts) and anything JWT-shaped. */
  redact(text: string): string {
    let out = text.split(this.#apiKey).join("[redacted]");
    for (const t of this.#tokens) {
      out = out.split(t).join("[redacted]");
      for (const part of t.split(".")) if (part.length >= 12) out = out.split(part).join("[redacted]");
    }
    return out.replace(JWT_SHAPE, "[redacted]");
  }

  #remember(token: string) {
    if (this.#tokens.size >= MAX_REMEMBERED_TOKENS) {
      const oldest = this.#tokens.values().next().value;
      if (oldest !== undefined) this.#tokens.delete(oldest);
    }
    this.#tokens.add(token);
  }

  async #call(
    operation: string,
    method: string,
    path: string,
    opts: { body?: Uint8Array | string; contentType?: string; binary?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ status: number; text: string; bytes?: Uint8Array }> {
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    try {
      const res = await this.#fetch(this.baseUrl + path, {
        method,
        headers: {
          Authorization: `Bearer ${this.#apiKey}`,
          "User-Agent": hubUserAgent(),
          ...(opts.contentType ? { "Content-Type": opts.contentType } : {}),
        },
        ...(opts.body !== undefined ? { body: opts.body as NonNullable<RequestInit["body"]> } : {}),
        signal: opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout,
        redirect: "error",
      });
      if (opts.binary && res.status === 200) {
        const bytes = new Uint8Array(await res.arrayBuffer());
        return { status: res.status, text: "", bytes };
      }
      return { status: res.status, text: await res.text() };
    } catch (err) {
      const name = (err as Error)?.name ?? "Error";
      const what = timeout.aborted
        ? `no answer within ${this.#timeoutMs} ms`
        : opts.signal?.aborted
          ? "stopped by the caller"
          : `network error (${name})`;
      throw new ViewerProviderError(
        "dws",
        operation,
        "unavailable",
        null,
        `DWS ${operation} failed: ${what}`,
      );
    }
  }

  #error(operation: string, r: { status: number; text: string }): ViewerProviderError {
    // The export and the Instant JSON read are GETs on a document: a 404 means it is gone.
    const detail = this.redact(dwsErrorFields(r.text)).slice(0, MAX_DETAIL);
    let kind: ViewerProviderErrorKind;
    if (r.status === 404 && operation !== "list" && operation !== "upload") kind = "missing";
    // An upload is a POST to a fixed path: a 404 there means DWS_API_URL or the path is wrong,
    // not that a document is missing, and only a change of configuration fixes it.
    else if (operation === "upload" && r.status === 404) kind = "config";
    // A size refusal is about these bytes, whatever words it uses ("exceeds the limit" would
    // otherwise read as a plan limit and be retried on every open).
    else if (operation === "upload" && r.status === 413) kind = "rejected";
    else if (
      r.status === 402 ||
      r.status === 429 ||
      (r.status >= 400 && r.status < 500 && QUOTA_WORDS.test(detail))
    )
      kind = "quota";
    else if (r.status === 401 || r.status === 403) kind = "auth";
    // On an upload, `rejected` means DWS refused the bytes themselves, and the hub remembers it
    // for the version (services/viewer-documents.ts): malformed (400), too large (413), not a type
    // DWS takes (415), unprocessable (422). Any other 4xx (408, 409, ...) says nothing about the
    // file and is retried like an outage.
    else if (operation === "upload" && r.status >= 400 && r.status < 500)
      kind = [400, 413, 415, 422].includes(r.status) ? "rejected" : "unavailable";
    else if (r.status >= 400 && r.status < 500) kind = "rejected";
    else kind = "unavailable";
    return new ViewerProviderError(
      "dws",
      operation,
      kind,
      r.status,
      `DWS ${operation} failed: HTTP ${r.status} (${kind})${detail ? `: ${detail}` : ""}`,
    );
  }
}

function assertDocumentId(id: string) {
  if (typeof id !== "string" || !DOCUMENT_ID.test(id)) throw new TypeError("not a DWS document id");
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Only the provider's `error`, `message` and `code` fields, as one line. Never the raw body.
 * Also used by the DWS build producer (renditions/dws-build.ts). Redact before keeping it.
 */
export function dwsErrorFields(text: string): string {
  const j = parseJson(text);
  if (!j || typeof j !== "object") return "";
  const parts: string[] = [];
  for (const k of ["error", "code", "message"]) {
    const v = (j as Record<string, unknown>)[k];
    if (typeof v === "string") parts.push(v);
    else if (v && typeof v === "object") {
      const inner = v as Record<string, unknown>;
      for (const ik of ["code", "message"])
        if (typeof inner[ik] === "string") parts.push(inner[ik] as string);
    }
  }
  return parts.join(" - ").replace(/\s+/g, " ");
}

/** The token's payload (claims are not secret; the signature is never used). */
function decodeClaims(token: string): Record<string, unknown> | null {
  try {
    return JSON.parse(Buffer.from(token.split(".")[1] as string, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function originOf(url: unknown): string | null {
  if (typeof url !== "string") return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : null;
  } catch {
    return null;
  }
}

/** Thrown by `dwsViewerClientFromEnv`; names the variables, never a value. */
export class DwsConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`DWS configuration: ${problems.join("; ")}`);
    this.name = "DwsConfigError";
  }
}

/** Builds the client from DWS_API_KEY and the optional DWS_API_URL, and nothing else. */
export function dwsViewerClientFromEnv(env: Record<string, string | undefined>): DwsViewerClient {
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
  return new DwsViewerClient({ apiKey: key as string, ...(url ? { baseUrl: url } : {}) });
}
