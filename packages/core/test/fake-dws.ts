// A small fake of the DWS Viewer API for tests (CI never calls DWS). It runs a node:http
// server in the test process on 127.0.0.1 and implements what the hub uses:
//   POST   /viewer/documents        upload (PDF body) -> {data: {document_id}}
//   DELETE /viewer/documents/:id    200, or 404 for an unknown id
//   GET    /viewer/documents        {data: [{id, title, created_at}], next_cursor, prev_cursor,
//                                    document_count}, paged as live DWS answered on 2026-11-23:
//                                    `page_size` entries (default `pageSize`), an opaque
//                                    next_cursor while more follow (asked for with `cursor`),
//                                    prev_cursor set on later pages, document_count the total
//   POST   /viewer/sessions         {jwt} (an unsigned JWT-shaped token with the request's claims),
//                                    also for a document it does not store, as live DWS does
//   GET /viewer/documents/:id/pdf the export: the uploaded bytes with
//                                    the document's annotations and form values appended as one
//                                    marker line; deterministic, as live DWS's export was seen to be
//   GET    /viewer/documents/:id/document.json  the Instant JSON: format, pdfId, annotations,
//                                    formFieldValues
//   POST   /viewer/documents/:id/apply_instant_json  multipart, an `instant.json` part: its
//                                    annotations are added (a new id each; the name kept, or the id)
//   GET    /viewer/documents/:id/document_info  {data: {pageCount}}, the pages counted in the
//                                    stored bytes (at least 1)
//   POST   /viewer/build            multipart: `instructions` (JSON) and the parts' files; for
//                                    Markdown output answers 200 text/markdown, as live DWS did for
//                                    a PDF on 2026-11-26 (renditions). `buildMarkdown` makes the text
//                                    (nothing is converted); `buildDelayMs` delays it;
//                                    `buildContentType` overrides the type
// Uploads are stored as sent, whatever their type: an Office file is not converted to a PDF, so
// its export is not a PDF. `apply_instant_json` and `document_info` are for the hand-run probe's
// dry run (apps/web/live/pdf-markup-probe.mjs), which also calls the build; the hub calls only the
// build, for renditions.
// An upload whose body carries such a marker brings its annotations back with new ids and the
// same names, as live DWS did with its own export (2026-11-23). An annotation in the marker
// without a name (a PDF annotation with no /NM, made with `annotatedPdf`) keeps no name and gets
// a new id on every upload, as live DWS did (2026-11-26: `name` null on both uploads of the same
// bytes, a different id each time, and no /NM in the export). What an editor does in the
// browser is simulated with `annotate`, `setFormValue` and `changePdf`.
// It records every request (method, path, the JSON body of session requests, whether the key
// matched), enforces a stored-document limit like the Free plan's, and can be told to fail the
// next calls of an operation, to delay uploads or exports, or to echo the caller's key and the last token it
// issued in its error bodies (to test that the hub never passes them on). `onListPage` lets a test
// change a listing page before it is sent, or the stored documents between pages.

import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type FakeDwsOperation =
  | "upload"
  | "delete"
  | "session"
  | "list"
  | "export"
  | "instant_json"
  | "apply_instant_json"
  | "document_info"
  | "build";

/** One annotation as the fake keeps it (a subset of Instant JSON's fields). */
export interface FakeAnnotation {
  id: string;
  /** null for an annotation that came from a PDF without /NM, as live DWS reports it. */
  name: string | null;
  type: string;
  pageIndex: number;
  creatorName?: string;
  text?: { format: "plain"; value: string };
  [field: string]: unknown;
}

/** What the fake stores per document. */
export interface FakeDocument {
  bytes: number;
  createdAt: Date;
  /** The uploaded bytes, without any annotation marker. */
  content: Buffer;
  annotations: FakeAnnotation[];
  formFieldValues: { name: string; value: string }[];
  /** Changes when the PDF itself changes (page operations), as Instant JSON's pdfId.changing. */
  pdfChanging: string;
}

const MARKER = "%AH-FAKE-DWS-STATE ";

export interface FakeDwsFailure {
  status: number;
  body?: unknown;
  /** How many calls fail (default 1). */
  times?: number;
}

export interface FakeDwsRequest {
  operation: FakeDwsOperation | "unknown";
  method: string;
  path: string;
  /** The query string, decoded: listings only. */
  query?: Record<string, string>;
  keyOk: boolean;
  /** Session requests only: the parsed JSON body. */
  json?: unknown;
  /** Uploads only: the body's size and content type. */
  bytes?: number;
  contentType?: string | undefined;
  /** Builds only: the parsed `instructions` and each file part (name, type, file name, size). */
  build?: {
    instructions: unknown;
    files: { field: string; type: string; filename: string; bytes: number }[];
    /** The multipart fields that were not files. */
    fields: string[];
  };
}

/** What `buildMarkdown` is given: the build's `document` part. */
export interface FakeDwsBuildInput {
  bytes: Buffer;
  type: string;
  filename: string;
  instructions: unknown;
}

/** One page of `GET /viewer/documents`, as the fake sends it. */
export interface FakeDwsListPage {
  data: { id: string; title: string; created_at: string }[];
  next_cursor: string | null;
  prev_cursor: string | null;
  document_count: number;
}

/** What `onListPage` is told about the request it answers. */
export interface FakeDwsListRequest {
  /** 0 for the first listing request this fake answers, 1 for the next, and so on. */
  call: number;
  /** The cursor sent, or null for a first page. */
  cursor: string | null;
  pageSize: number;
}

export interface FakeDwsOptions {
  apiKey?: string;
  /** Stored documents allowed before uploads are refused (Free plan: 10). */
  maxDocuments?: number;
  /** The Document Engine the tokens point at (their `server_url`). */
  serverUrl?: string;
}

export class FakeDws {
  readonly apiKey: string;
  readonly serverUrl: string;
  maxDocuments: number;
  readonly documents = new Map<string, FakeDocument>();
  /**
   * Called before each export is answered, with the document id and how many exports of it came
   * before. A test changes the document here to simulate an editor working during a save.
   */
  onExport: ((id: string, exportsBefore: number) => void) | null = null;
  /** Called with each new document's id once it is stored, before the upload is answered. */
  onUpload: ((id: string) => void) | null = null;
  #exports = new Map<string, number>();
  /**
   * Live DWS issues a session for a document id it does not store (201, seen 2026-11-23), and so
   * does this fake by default. True: answer 404 instead (a stricter provider).
   */
  sessionsRequireDocument = false;
  /**
   * Entries per listing page when the request sends no `page_size`: 10, as Document Engine's
   * default (its source, 2026-11-01). A request's `page_size` overrides it, as on live DWS.
   */
  pageSize = 10;
  /**
   * Called with each listing page before it is sent. It may return a changed page (a provider
   * that misbehaves across pages) or change `documents` (documents added or deleted between
   * pages). Null: pages are sent as computed.
   */
  onListPage: ((page: FakeDwsListPage, request: FakeDwsListRequest) => FakeDwsListPage | undefined) | null =
    null;
  readonly requests: FakeDwsRequest[] = [];
  readonly issuedTokens: string[] = [];
  /** Milliseconds every upload waits before answering. */
  uploadDelayMs = 0;
  /**
   * Called when an upload arrives (after the key check), before it is answered; the upload waits
   * for what it returns. A barrier for tests: hold the upload while the test changes state.
   */
  holdUpload: (() => Promise<void> | void) | null = null;
  /** The Markdown a build answers. Default: a heading and the document's type and size. */
  buildMarkdown: (input: FakeDwsBuildInput) => string | Buffer = (d) =>
    `# Fake DWS build\n\n${d.bytes.byteLength} bytes of ${d.type}\n`;
  /** The content type of a successful build's answer. */
  buildContentType = "text/markdown";
  /** Milliseconds every build waits before answering. */
  buildDelayMs = 0;
  /** Milliseconds every export waits before answering (a slow or hanging DWS). */
  exportDelayMs = 0;
  /** Holds an export before it answers. The promise resolves if the caller disconnects during the hold. */
  holdExport: ((closed: Promise<void>) => Promise<void>) | null = null;
  /** When true, error bodies include the Authorization header and the last token issued. */
  echoSecrets = false;
  #failures = new Map<FakeDwsOperation, FakeDwsFailure[]>();
  // Listing order: a sequence number per stored document, given in insertion order, so that a
  // cursor ("after number n") stays meaningful while documents come and go, as a keyset would.
  #seq = new WeakMap<object, number>();
  #nextSeq = 0;
  #listCalls = 0;
  #server: Server | null = null;
  url = "";

  constructor(opts: FakeDwsOptions = {}) {
    this.apiKey = opts.apiKey ?? `fake_dws_key_${randomBytes(16).toString("hex")}`;
    this.maxDocuments = opts.maxDocuments ?? 10;
    this.serverUrl = opts.serverUrl ?? "https://de.fake-engine.example.test";
  }

  get uploads(): number {
    return this.requests.filter((r) => r.operation === "upload").length;
  }
  get sessions(): FakeDwsRequest[] {
    return this.requests.filter((r) => r.operation === "session");
  }
  get deletes(): number {
    return this.requests.filter((r) => r.operation === "delete").length;
  }
  count(operation: FakeDwsOperation): number {
    return this.requests.filter((r) => r.operation === operation).length;
  }

  /** A document stored by someone else on the same account (not through the hub). */
  addExternalDocument(createdAt = new Date()): string {
    const id = newDocumentId();
    this.documents.set(id, blankDocument(Buffer.from("x"), createdAt));
    return id;
  }

  /** The stored document, or throws. */
  doc(id: string): FakeDocument {
    const d = this.documents.get(id);
    if (!d) throw new Error(`fake DWS: no document ${id}`);
    return d;
  }

  /** As an editor's browser would: adds an annotation (a new id; the name defaults to it). */
  annotate(id: string, a: Partial<FakeAnnotation> & { type?: string } = {}): FakeAnnotation {
    const annId = newDocumentId();
    const full: FakeAnnotation = {
      id: annId,
      name: a.name ?? annId,
      type: a.type ?? "pspdfkit/ink",
      pageIndex: a.pageIndex ?? 0,
      ...a,
    } as FakeAnnotation;
    full.id = annId;
    this.doc(id).annotations.push(full);
    return full;
  }

  /** As an editor's browser would: changes the fields of the annotation with this name (or, unnamed, this id). */
  changeAnnotation(id: string, key: string, fields: Record<string, unknown>) {
    const a = this.doc(id).annotations.find((x) => x.name === key || x.id === key);
    if (!a) throw new Error(`fake DWS: no annotation ${key}`);
    Object.assign(a, fields);
  }

  /** Removes the annotation with this name (or, unnamed, this id). */
  removeAnnotation(id: string, key: string) {
    const d = this.doc(id);
    d.annotations = d.annotations.filter((x) => x.name !== key && x.id !== key);
  }

  setFormValue(id: string, name: string, value: string) {
    const d = this.doc(id);
    d.formFieldValues = [...d.formFieldValues.filter((f) => f.name !== name), { name, value }];
  }

  /** As a page operation would: the PDF itself changes. */
  changePdf(id: string) {
    const d = this.doc(id);
    d.content = Buffer.concat([d.content, Buffer.from("\n% page operation\n")]);
    d.pdfChanging = digest(d.content);
  }

  /** The next `times` calls of `operation` answer with this status and body. */
  failNext(operation: FakeDwsOperation, failure: FakeDwsFailure) {
    const list = this.#failures.get(operation) ?? [];
    list.push({ times: 1, ...failure });
    this.#failures.set(operation, list);
  }

  async start(): Promise<this> {
    this.#server = createServer((req, res) => {
      void this.#handle(req, res).then(
        ({ status, body, raw, contentType }) => {
          if (res.destroyed) return;
          if (raw) {
            res.writeHead(status, { "Content-Type": contentType ?? "application/pdf" }).end(raw);
            return;
          }
          const text = JSON.stringify(body ?? {});
          res.writeHead(status, { "Content-Type": "application/json" }).end(text);
        },
        () => res.writeHead(500).end("{}"),
      );
    });
    await new Promise<void>((ok) => this.#server?.listen(0, "127.0.0.1", () => ok()));
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    const s = this.#server;
    this.#server = null;
    if (s) await new Promise<void>((ok) => s.close(() => ok()));
  }

  #takeFailure(op: FakeDwsOperation): FakeDwsFailure | null {
    const list = this.#failures.get(op);
    const f = list?.[0];
    if (!f) return null;
    f.times = (f.times ?? 1) - 1;
    if (f.times <= 0) list?.shift();
    return f;
  }

  #errorBody(message: string, req: IncomingMessage) {
    if (!this.echoSecrets) return { error: message };
    return {
      error: message,
      message: `${message}; you sent ${req.headers.authorization ?? ""}; last token ${this.issuedTokens.at(-1) ?? ""}`,
    };
  }

  async #handle(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<{ status: number; body?: unknown; raw?: Buffer; contentType?: string }> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname;
    const method = req.method ?? "GET";
    const keyOk = req.headers.authorization === `Bearer ${this.apiKey}`;
    let operation: FakeDwsOperation | "unknown" = "unknown";
    if (path === "/viewer/documents" && method === "POST") operation = "upload";
    else if (path === "/viewer/documents" && method === "GET") operation = "list";
    else if (path.startsWith("/viewer/documents/") && method === "DELETE") operation = "delete";
    else if (/^\/viewer\/documents\/[^/]+\/pdf$/.test(path) && method === "GET") operation = "export";
    else if (/^\/viewer\/documents\/[^/]+\/document\.json$/.test(path) && method === "GET")
      operation = "instant_json";
    else if (path === "/viewer/sessions" && method === "POST") operation = "session";
    else if (/^\/viewer\/documents\/[^/]+\/apply_instant_json$/.test(path) && method === "POST")
      operation = "apply_instant_json";
    else if (/^\/viewer\/documents\/[^/]+\/document_info$/.test(path) && method === "GET")
      operation = "document_info";
    else if (path === "/viewer/build" && method === "POST") operation = "build";
    const entry: FakeDwsRequest = { operation, method, path, keyOk };
    if (operation === "list") entry.query = Object.fromEntries(url.searchParams);
    if (operation === "upload") {
      entry.bytes = raw.byteLength;
      entry.contentType = req.headers["content-type"];
    }
    if (operation === "session") {
      try {
        entry.json = JSON.parse(raw.toString("utf8"));
      } catch {
        entry.json = null;
      }
    }
    let document: FakeDwsBuildInput | null = null;
    if (operation === "build") {
      const parsed = await parseBuild(raw, req.headers["content-type"]);
      entry.build = parsed.record;
      document = parsed.document;
    }
    this.requests.push(entry);
    if (operation === "unknown") return { status: 404, body: { error: "no such route" } };
    if (!keyOk) return { status: 401, body: this.#errorBody("unauthorized", req) };
    const failure = this.#takeFailure(operation);
    if (failure)
      return { status: failure.status, body: failure.body ?? this.#errorBody("injected failure", req) };

    switch (operation) {
      case "build": {
        if (this.buildDelayMs > 0) await new Promise((r) => setTimeout(r, this.buildDelayMs));
        const output = (entry.build?.instructions as { output?: { type?: unknown } } | null)?.output?.type;
        if (!document) {
          return { status: 400, body: { details: "The request is malformed", status: 400 } };
        }
        if (output === "image") {
          // Minimal valid 1x1 PNG so cover pre-warm and /cover tests work against FakeDws.
          const png = Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
            "base64",
          );
          return { status: 200, raw: png, contentType: "image/png" };
        }
        if (output !== "markdown") {
          return { status: 400, body: { details: "The request is malformed", status: 400 } };
        }
        const md = this.buildMarkdown(document);
        return {
          status: 200,
          raw: typeof md === "string" ? Buffer.from(md, "utf8") : md,
          contentType: this.buildContentType,
        };
      }
      case "upload": {
        if (this.uploadDelayMs > 0) await new Promise((r) => setTimeout(r, this.uploadDelayMs));
        if (this.holdUpload) await this.holdUpload();
        if (this.documents.size >= this.maxDocuments) {
          return { status: 403, body: this.#errorBody("document limit of your plan exceeded", req) };
        }
        const id = newDocumentId();
        this.documents.set(id, importDocument(raw));
        this.onUpload?.(id);
        return { status: 200, body: { data: { document_id: id } } };
      }
      case "delete": {
        const id = decodeURIComponent(path.slice("/viewer/documents/".length));
        if (!this.documents.delete(id))
          return { status: 404, body: this.#errorBody("document not found", req) };
        return { status: 200, body: { data: {} } };
      }
      case "list":
        return this.#list(url.searchParams);
      case "export":
      case "instant_json": {
        const id = decodeURIComponent(path.split("/")[3] ?? "");
        if (operation === "export") {
          if (this.holdExport) {
            await this.holdExport(new Promise<void>((resolve) => res.once("close", resolve)));
          }
          if (this.exportDelayMs > 0) await new Promise((r) => setTimeout(r, this.exportDelayMs));
          const before = this.#exports.get(id) ?? 0;
          this.#exports.set(id, before + 1);
          this.onExport?.(id, before);
        }
        const d = this.documents.get(id);
        if (!d) return { status: 404, body: this.#errorBody("document not found", req) };
        if (operation === "export") return { status: 200, raw: exportDocument(d) };
        return {
          status: 200,
          body: {
            format: "https://pspdfkit.com/instant-json/v1",
            pdfId: { permanent: digest(d.content.subarray(0, 16)), changing: d.pdfChanging },
            ...(d.annotations.length > 0 ? { annotations: d.annotations } : {}),
            ...(d.formFieldValues.length > 0
              ? {
                  formFieldValues: d.formFieldValues.map((f) => ({
                    v: 1,
                    type: "pspdfkit/form-field-value",
                    name: f.name,
                    value: f.value,
                  })),
                }
              : {}),
          },
        };
      }
      case "apply_instant_json": {
        const d = this.documents.get(decodeURIComponent(path.split("/")[3] ?? ""));
        if (!d) return { status: 404, body: this.#errorBody("document not found", req) };
        const part = multipartParts(raw, req.headers["content-type"]).get("instant.json");
        let json: { annotations?: Partial<FakeAnnotation>[] } | null = null;
        try {
          json = part ? JSON.parse(part.toString("utf8")) : null;
        } catch {}
        if (!json || typeof json !== "object") return { status: 400, body: { error: "no instant.json" } };
        for (const a of json.annotations ?? []) {
          const annId = newDocumentId();
          d.annotations.push({ ...a, id: annId, name: a.name ?? annId } as FakeAnnotation);
        }
        return { status: 200, body: {} };
      }
      case "document_info": {
        const d = this.documents.get(decodeURIComponent(path.split("/")[3] ?? ""));
        if (!d) return { status: 404, body: this.#errorBody("document not found", req) };
        const pages = (d.content.toString("latin1").match(/\/Type\s*\/Page(?![A-Za-z])/g) ?? []).length;
        return { status: 200, body: { data: { pageCount: Math.max(1, pages) } } };
      }
      case "session": {
        const body = entry.json as { allowed_documents?: { document_id?: string }[]; exp?: number } | null;
        for (const d of body?.allowed_documents ?? []) {
          if (!d.document_id || (this.sessionsRequireDocument && !this.documents.has(d.document_id))) {
            return { status: 404, body: this.#errorBody("document not found", req) };
          }
        }
        const now = Math.floor(Date.now() / 1000);
        const claims = {
          ...(body ?? {}),
          iat: now,
          server_url: `${this.serverUrl}/`,
          jti: randomBytes(8).toString("hex"),
        };
        const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
        const jwt = `${enc({ alg: "none", typ: "JWT" })}.${enc(claims)}.${randomBytes(24).toString("base64url")}`;
        this.issuedTokens.push(jwt);
        return { status: 201, body: { jwt } };
      }
    }
  }

  #list(params: URLSearchParams): { status: number; body: unknown } {
    const call = this.#listCalls++;
    const sizeParam = params.get("page_size");
    const size = sizeParam === null ? this.pageSize : Number(sizeParam);
    if (!Number.isSafeInteger(size) || size < 1) {
      return { status: 400, body: { error: "page_size must be a positive integer" } };
    }
    const cursor = params.get("cursor");
    let after = -1;
    if (cursor !== null) {
      const c = decodeCursor(cursor);
      if (c?.[0] !== "next") return { status: 400, body: { error: "invalid cursor" } };
      after = c[1];
    }
    const all = [...this.documents.entries()].map(([id, d]) => {
      let seq = this.#seq.get(d);
      if (seq === undefined) {
        seq = this.#nextSeq++;
        this.#seq.set(d, seq);
      }
      return { seq, id, title: "document", created_at: d.createdAt.toISOString() };
    });
    all.sort((a, b) => a.seq - b.seq);
    const rest = all.filter((d) => d.seq > after);
    const page = rest.slice(0, size);
    const last = page.at(-1);
    const first = page[0];
    const computed: FakeDwsListPage = {
      data: page.map(({ id, title, created_at }) => ({ id, title, created_at })),
      next_cursor: rest.length > page.length && last ? encodeCursor(["next", last.seq]) : null,
      prev_cursor: cursor !== null && first ? encodeCursor(["prev", first.seq]) : null,
      document_count: all.length,
    };
    const sent = this.onListPage?.(computed, { call, cursor, pageSize: size }) ?? computed;
    return { status: 200, body: sent };
  }
}

/** The parts of a multipart/form-data body by name (enough for the probe's own requests). */
function multipartParts(raw: Buffer, contentType: string | undefined): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType ?? "");
  const b = boundary?.[1] ?? boundary?.[2];
  if (!b) return out;
  const sep = Buffer.from(`--${b}`);
  let at = raw.indexOf(sep);
  while (at >= 0) {
    const next = raw.indexOf(sep, at + sep.length);
    if (next < 0) break;
    const part = raw.subarray(at + sep.length + 2, next - 2); // past CRLF, before CRLF
    const headerEnd = part.indexOf("\r\n\r\n");
    if (headerEnd >= 0) {
      const name = /name="([^"]*)"/.exec(part.subarray(0, headerEnd).toString("latin1"))?.[1];
      if (name !== undefined) out.set(name, Buffer.from(part.subarray(headerEnd + 4)));
    }
    at = next;
  }
  return out;
}

/** A build request's multipart body, read with the platform's own parser. */
async function parseBuild(
  raw: Buffer,
  contentType: string | undefined,
): Promise<{ record: NonNullable<FakeDwsRequest["build"]>; document: FakeDwsBuildInput | null }> {
  const record: NonNullable<FakeDwsRequest["build"]> = { instructions: null, files: [], fields: [] };
  let form: FormData;
  try {
    form = await new Request("http://fake/", {
      method: "POST",
      body: new Uint8Array(raw),
      headers: { "Content-Type": contentType ?? "" },
    }).formData();
  } catch {
    return { record, document: null };
  }
  let document: FakeDwsBuildInput | null = null;
  const files: { field: string; file: File }[] = [];
  for (const [field, value] of form.entries()) {
    if (typeof value === "string") {
      record.fields.push(field);
      if (field === "instructions") record.instructions = parseOrNull(value);
    } else files.push({ field, file: value });
  }
  for (const { field, file } of files) {
    const bytes = Buffer.from(await file.arrayBuffer());
    record.files.push({ field, type: file.type, filename: file.name, bytes: bytes.byteLength });
    if (field === "instructions") record.instructions = parseOrNull(bytes.toString("utf8"));
    if (field === "document")
      document = { bytes, type: file.type, filename: file.name, instructions: record.instructions };
  }
  if (document) document.instructions = record.instructions;
  return { record, document };
}

function parseOrNull(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function newDocumentId(): string {
  return randomBytes(13).toString("hex").toUpperCase().slice(0, 26);
}
function digest(b: Buffer): string {
  return createHash("sha256").update(b).digest("base64").slice(0, 24);
}
function blankDocument(content: Buffer, createdAt = new Date()): FakeDocument {
  return {
    bytes: content.byteLength,
    createdAt,
    content,
    annotations: [],
    formFieldValues: [],
    pdfChanging: digest(content),
  };
}
/** The export: the content, then one marker line with the state (names kept, ids left out). */
function exportDocument(d: FakeDocument): Buffer {
  const state = {
    annotations: d.annotations.map(({ id: _id, ...rest }) => rest),
    formFieldValues: d.formFieldValues,
  };
  return Buffer.concat([
    d.content,
    Buffer.from(`\n${MARKER}${Buffer.from(JSON.stringify(state)).toString("base64")}\n`, "latin1"),
  ]);
}
/** An upload: an export of this fake brings its state back, with new annotation ids. */
function importDocument(raw: Buffer): FakeDocument {
  const text = raw.toString("latin1");
  const at = text.lastIndexOf(`\n${MARKER}`);
  if (at < 0) return blankDocument(raw);
  const content = raw.subarray(0, at);
  const d = blankDocument(Buffer.from(content));
  d.bytes = raw.byteLength;
  try {
    const line = text.slice(at + 1 + MARKER.length).trim();
    const state = JSON.parse(Buffer.from(line, "base64").toString("utf8")) as {
      annotations?: Omit<FakeAnnotation, "id">[];
      formFieldValues?: { name: string; value: string }[];
    };
    d.annotations = (state.annotations ?? []).map(
      (a) => ({ ...a, id: newDocumentId(), name: a.name || null }) as FakeAnnotation,
    );
    d.formFieldValues = state.formFieldValues ?? [];
  } catch {
    // not a state line after all: the bytes are a PDF like any other
  }
  return d;
}

/**
 * A PDF that already carries annotations without a stored name (no /NM), as an agent might
 * upload: each upload of these bytes to the fake gives the marks no name and new ids.
 */
export function annotatedPdf(
  content: string,
  annotations: (Omit<FakeAnnotation, "id" | "name"> & { name?: undefined })[],
): Buffer {
  const state = { annotations, formFieldValues: [] };
  return Buffer.concat([
    Buffer.from(content, "latin1"),
    Buffer.from(`\n${MARKER}${Buffer.from(JSON.stringify(state)).toString("base64")}\n`, "latin1"),
  ]);
}

// Opaque to the client, like live DWS's (base64url of a JSON array starting with "next").
function encodeCursor(c: ["next" | "prev", number]): string {
  return Buffer.from(JSON.stringify(c)).toString("base64url");
}
function decodeCursor(s: string): ["next" | "prev", number] | null {
  try {
    const c = JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
    return Array.isArray(c) && (c[0] === "next" || c[0] === "prev") && Number.isSafeInteger(c[1])
      ? [c[0], c[1]]
      : null;
  } catch {
    return null;
  }
}

/** Starts a fake DWS; call `stop()` when done. */
export async function startFakeDws(opts: FakeDwsOptions = {}): Promise<FakeDws> {
  return new FakeDws(opts).start();
}
