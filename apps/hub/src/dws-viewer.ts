// The document viewer provider: DWS Viewer API sessions on hub-managed DWS documents (core
// services/viewer-documents.ts keeps one DWS document per item version, as a cache of our own
// bytes). The browser gets a session token for one document and nothing else; the API key
// stays in the DWS client (core viewerstore/dws.ts), which is built from the environment.
//
// PDF, XLSX and DOCX versions open here, read-only. For XLSX and DOCX the hub uploads the
// original bytes with their Office media type and DWS converts its cached copy; the hub stores
// nothing new and the download stays the original. DOCX goes this way only until a Document
// Authoring viewer exists. Markup (working copies) stays PDF-only.

import {
  type CoreDeps,
  type DataClass,
  type DwsSession,
  type DwsViewerClient,
  discardWorkingCopy,
  type EffectiveRole,
  ForbiddenError,
  getWorkingCopyStatus,
  openViewerDocument,
  openWorkingCopy,
  saveWorkingCopy,
  ViewerNotAllowedError,
  ViewerProviderError,
} from "@artifact-hub/core";
import { type Config, isAllowedNutrientDocumentEngineOrigin } from "./config.js";
import { HttpError, invalid } from "./errors.js";
import type {
  DocumentViewerKind,
  DocumentViewerProvider,
  PdfMarkupProvider,
  ViewerPurpose,
  ViewerSessionGrant,
  ViewerSessionRequest,
} from "./viewers.js";

/**
 * The DWS permissions of a session, as a function of the person's role and the session's
 * purpose. The whole table, in one place:
 *
 * | purpose | viewer   | commenter | editor                        | owner                         |
 * |---------|----------|-----------|-------------------------------|-------------------------------|
 * | view    | ["read"] | ["read"]  | ["read"]                      | ["read"]                      |
 * | edit    | refused  | refused   | ["read", "write", "download"] | ["read", "write", "download"] |
 *
 * `view` is read-only for every role, editors and owners included. The DWS document a view
 * session opens is the hub's copy of one immutable version, shared by everyone who opens that
 * version and evictable at any time. A write session on it would let its holder change what
 * every reader of that version sees, with no new version and no audit row, and the change would
 * vanish when the copy is evicted. Writing belongs on a per-item working copy whose saves become
 * versions; that is Milestone 4, not this viewer. `read` alone is what DWS enforces: a read-only
 * session's writes are refused by the server (spikes/dws-sessions/RESULT.md, section 6).
 *
 * `edit` is only ever used on an item's working copy (Milestone 4, C67: PdfMarkupProvider
 * below), with the role read just before the session is issued. It carries `download`
 * because content editing and the SDK's export need it (seen in the live check). Viewers and
 * commenters are refused, never given a narrower session.
 *
 * No other DWS claim is ever sent: no `write` outside `edit`, no collaboration permissions, no
 * `user_id`, no names.
 */
export function sessionPermissions(role: EffectiveRole, purpose: ViewerPurpose): readonly string[] {
  if (role === "none") throw new ForbiddenError("no access");
  if (purpose === "view") return ["read"];
  if (purpose === "edit") {
    if (role === "editor" || role === "owner") return ["read", "write", "download"];
    throw new ForbiddenError("editing a PDF requires the editor role");
  }
  throw new TypeError("unknown viewer purpose");
}

/**
 * The data classes whose bytes may be copied to DWS. Customer is always excluded so customer data
 * is never transmitted to external document-processing APIs. Working and confidential may go to DWS.
 */
export const DWS_DATA_CLASSES: readonly DataClass[] = ["working", "confidential"];

/**
 * The data classes whose bytes this provider may copy to DWS for an item of `kind`:
 * PDF allows working and confidential; XLSX and DOCX use `DWS_OFFICE_DATA_CLASSES` (default
 * working only) and never inherit the PDF list. Customer is never allowed on either.
 */
export function dwsDataClassesFor(
  kind: string,
  officeDataClasses: readonly DataClass[],
): readonly DataClass[] {
  const list =
    kind === "pdf" ? DWS_DATA_CLASSES : kind === "xlsx" || kind === "docx" ? officeDataClasses : [];
  return list.filter((c) => c !== "customer");
}

/** The item kinds this provider opens in the browser. Markup is for `pdf` only. */
export const DWS_VIEWER_KINDS: readonly DocumentViewerKind[] = ["pdf", "xlsx", "docx"];

/** The viewer's name in what people read: "PDF", "Excel", "Word". */
export const VIEWER_LABEL: Record<DocumentViewerKind, string> = { pdf: "PDF", xlsx: "Excel", docx: "Word" };

export const viewerNotAllowedMessage = (kind: DocumentViewerKind = "pdf") =>
  `This item's data class is not opened in the ${VIEWER_LABEL[kind]} viewer; download the original instead.`;
export const viewerUnavailableMessage = (kind: DocumentViewerKind = "pdf") =>
  `the ${VIEWER_LABEL[kind]} viewer is temporarily unavailable; download the original instead`;
export const viewerMisconfiguredMessage = (kind: DocumentViewerKind = "pdf") =>
  `The ${VIEWER_LABEL[kind]} viewer is not set up correctly on this hub. Download the original instead.`;
export const viewerCannotOpenMessage = (kind: DocumentViewerKind = "pdf") =>
  `The ${VIEWER_LABEL[kind]} viewer could not open this file. Download the original instead.`;
export const VIEWER_NOT_ALLOWED_MESSAGE = viewerNotAllowedMessage("pdf");
export const VIEWER_UNAVAILABLE_MESSAGE = viewerUnavailableMessage("pdf");
export const VIEWER_MISCONFIGURED_MESSAGE = viewerMisconfiguredMessage("pdf");
export const VIEWER_CANNOT_OPEN_MESSAGE = viewerCannotOpenMessage("pdf");

/** 403 for an item whose data class may not go to DWS. Not temporary, so never a 503. */
export const viewerNotAllowed = (kind: DocumentViewerKind = "pdf") =>
  new HttpError(403, "viewer_not_allowed", viewerNotAllowedMessage(kind));

/** 503 for what may pass by itself: a plan limit, an outage, an answer that cannot be read. */
export const viewerUnavailable = (kind: DocumentViewerKind = "pdf") =>
  new HttpError(503, "viewer_unavailable", viewerUnavailableMessage(kind));

/**
 * 503 for a hub that DWS will not serve as configured: the key refused (`auth`) or a session for
 * a Document Engine the page policy does not admit (`config`). A 5xx, because the fault is on
 * the server and nothing in the request can change it; its own code, because retrying does not
 * help until an operator acts (the web app offers no "Try again").
 */
export const viewerMisconfigured = (kind: DocumentViewerKind = "pdf") =>
  new HttpError(503, "viewer_misconfigured", viewerMisconfiguredMessage(kind));

/**
 * 422 for a file DWS refused to take (an upload answered with a 4xx that is not a plan limit or
 * the key). A 4xx, because it is a property of this version's bytes, which never change: the same
 * request will get the same answer, and generic clients do not retry a 4xx. The refusal is
 * remembered for the version (core VIEWER_UPLOAD_REJECTED_RETRY_MS), so asking again does not
 * spend another upload.
 */
export const viewerCannotOpen = (kind: DocumentViewerKind = "pdf") =>
  new HttpError(422, "viewer_cannot_open", viewerCannotOpenMessage(kind));

/**
 * After DWS refuses the key (401 or 403 that is not a plan limit), this process refuses opens
 * without calling DWS for this long, then asks DWS again. A key changes only with a restart, but
 * DWS's side (the application, the plan) can change without one.
 */
export const AUTH_BREAKER_COOLDOWN_MS = 5 * 60 * 1000;

/**
 * At most one existence check (a DWS listing, one call per 100 documents, not metered as far as seen) per person per
 * this interval, per hub process, for each item and for the viewer and the editor apart. A recheck asked for sooner is an ordinary open.
 */
export const RECHECK_INTERVAL_MS = 30_000;

export interface DwsPdfProviderOptions {
  deps: CoreDeps;
  client: DwsViewerClient;
  config: Pick<
    Config,
    | "dwsDocumentEngineOrigins"
    | "dwsMaxDocuments"
    | "dwsSessionTtlSeconds"
    | "dwsMaxWorkingCopies"
    | "dwsOfficeDataClasses"
  >;
  log?: Pick<Console, "log" | "error">;
  /** Test seam: the clock for `exp`, the recheck interval and the breaker's cool-down. */
  now?: () => number;
  /** Whether DWS may open DOCX items (false when Document Authoring is ready; default true). */
  allowDocx?: boolean;
}

/**
 * The open breaker: DWS cannot serve this hub as configured. `until` null: until the process
 * restarts (an engine mismatch; configuration changes only with a restart, and every try would
 * spend a session).
 */
interface Breaker {
  kind: "auth" | "config";
  until: number | null;
  /** The redacted reason, for the log. */
  reason: string;
  /** Opens refused since it opened. */
  refused: number;
}

const BREAKER_LABEL = { auth: "authorisation error", config: "configuration error" } as const;

export function createDwsPdfProvider(
  opts: DwsPdfProviderOptions,
): DocumentViewerProvider & PdfMarkupProvider {
  const { deps, client, config } = opts;
  const log = opts.log ?? console;
  const now = opts.now ?? Date.now;
  // Per-process memory: the last existence check per person.
  const lastRecheck = new Map<string, number>();
  // Per-process: open while DWS cannot serve this hub as configured (`failure` opens it).
  let breaker: Breaker | null = null;
  /**
   * Refuses the open with the misconfigured answer, without calling DWS, while the breaker is
   * open. Runs after the access check (in `accept`), so a person without access still gets the
   * standard 404. Logs the count of refused opens at 1, 10, 100... rather than once per refusal.
   */
  const refuseWhileBroken = (kind: DocumentViewerKind) => {
    const b = breaker;
    if (!b) return;
    if (b.until !== null && now() >= b.until) {
      log.log(
        `hub: pdf viewer breaker closed: the ${BREAKER_LABEL[b.kind]} cool-down ended after ${b.refused} refused opens; asking DWS again`,
      );
      breaker = null;
      return;
    }
    b.refused++;
    if (/^10*$/.test(String(b.refused))) {
      log.error(
        `hub: pdf viewer ${BREAKER_LABEL[b.kind]}: ${b.refused} opens refused without calling DWS so far (${b.reason})`,
      );
    }
    throw viewerMisconfigured(kind);
  };
  /**
   * What the person sees and what the log says for a provider failure, by kind, in one place.
   * Every message from the provider goes through the client's `redact` before it is logged; none
   * reaches the person.
   */
  const failure = (err: ViewerProviderError, kind: DocumentViewerKind = "pdf"): HttpError => {
    const reason = client.redact(err.message);
    if (err.kind === "auth" || err.kind === "config") {
      const until = err.kind === "config" ? null : now() + AUTH_BREAKER_COOLDOWN_MS;
      breaker = { kind: err.kind, until, reason, refused: 0 };
      log.error(
        `hub: pdf viewer ${BREAKER_LABEL[err.kind]}: ${reason}; opens are refused without calling DWS ${
          until === null ? "until the hub restarts" : `for ${AUTH_BREAKER_COOLDOWN_MS / 1000} s`
        }`,
      );
      return viewerMisconfigured(kind);
    }
    if (err.kind === "rejected" && err.operation === "upload") {
      log.error(`hub: ${kind} viewer cannot open the file: ${reason}`);
      return viewerCannotOpen(kind);
    }
    log.error(`hub: ${kind} viewer unavailable: ${reason} [kind=${err.kind}]`);
    return viewerUnavailable(kind);
  };
  /**
   * `what`: the viewer's copy or the editor's working copy. Each has its own window per person
   * and item (wave-1 review): a viewer that rechecked a moment ago must not use up the editor's
   * recheck of a different document, which would then be skipped without the editor knowing.
   */
  const recheckAllowed = (request: ViewerSessionRequest, what: "viewer" | "editor"): boolean => {
    if (!request.recheck) return false;
    const key = JSON.stringify([request.principal, what, request.itemId]);
    const t = now();
    const last = lastRecheck.get(key);
    if (last !== undefined && t - last < RECHECK_INTERVAL_MS) {
      log.log(`hub: viewer recheck skipped: asked again within ${RECHECK_INTERVAL_MS / 1000} s`);
      return false;
    }
    if (lastRecheck.size > 10_000) {
      for (const [k, v] of lastRecheck) if (t - v >= RECHECK_INTERVAL_MS) lastRecheck.delete(k);
    }
    lastRecheck.set(key, t);
    return true;
  };
  /**
   * One DWS session for one document, nothing personal in it. The page policy allows only the
   * configured engines; a session for another one could not load, so say why here instead of in
   * the person's console. The engine is DWS's for the key's application, so this answer will not
   * change until the configuration does: a configuration error, and the breaker stays open
   * until the restart that changes it.
   */
  const createSession = async (
    documentId: string,
    permissions: readonly string[],
    purpose: ViewerPurpose,
  ): Promise<DwsSession> => {
    const exp = Math.floor(now() / 1000) + config.dwsSessionTtlSeconds;
    log.log(`hub: viewer session: provider=dws purpose=${purpose}`);
    const s = await client.createSession({
      allowed_documents: [{ document_id: documentId, permissions }],
      exp,
    });
    const pinned = config.dwsDocumentEngineOrigins.length > 0;
    const allowed = pinned
      ? Boolean(s.serverOrigin && config.dwsDocumentEngineOrigins.includes(s.serverOrigin))
      : Boolean(s.serverOrigin && isAllowedNutrientDocumentEngineOrigin(s.serverOrigin));
    if (!allowed) {
      const detail = pinned
        ? `DWS session points at Document Engine ${s.serverOrigin ?? "(none)"}, which DWS_DOCUMENT_ENGINE_ORIGINS does not list`
        : `DWS session points at Document Engine ${s.serverOrigin ?? "(none)"}, which is not an allowed Nutrient HTTPS origin (*.nutrient.io, *.nutrient-powered.io)`;
      throw new ViewerProviderError("dws", "session", "config", null, detail);
    }
    return s;
  };
  /** Provider failures from the markup calls, mapped as for the viewer. */
  const mapped = (err: unknown): unknown => {
    if (err instanceof ViewerNotAllowedError) return viewerNotAllowed();
    if (err instanceof ViewerProviderError) return failure(err);
    return err;
  };
  const workingCopyLimits = {
    store: client,
    maxDocuments: config.dwsMaxDocuments,
    maxWorkingCopies: config.dwsMaxWorkingCopies,
    sessionTtlMs: config.dwsSessionTtlSeconds * 1000,
    log: (line: string) => log.log(line),
    error: (line: string) => log.error(line),
  };
  return {
    kind: "pdf",
    /**
     * An edit session on the item's working copy: created from the current version when
     * there is none. Same breaker, data classes, failure answers and engine check as the viewer.
     * The permissions are `sessionPermissions(role, "edit")` for the role read just before the
     * session (core openWorkingCopy reads it again).
     */
    async openEditSession(request) {
      const recheck = recheckAllowed({ ...request, versionId: null, purpose: "edit" }, "editor");
      let permissions: readonly string[] = [];
      try {
        const opened = await openWorkingCopy<DwsSession>(deps, request.principal, request.itemId, {
          ...workingCopyLimits,
          dataClasses: DWS_DATA_CLASSES,
          recheck,
          ...(request.renewal ? { renewal: request.renewal } : {}),
          ...(request.actorVerification ? { actorVerification: request.actorVerification } : {}),
          accept: (item) => {
            if (item.kind !== "pdf") throw invalid("only pdf items can be marked up");
            sessionPermissions(item.role, "edit");
            refuseWhileBroken("pdf");
          },
          session: (documentId, role) => {
            permissions = sessionPermissions(role, "edit");
            return createSession(documentId, permissions, "edit");
          },
          auditDetail: (s) => ({
            provider: "dws",
            purpose: "edit",
            permissions: [...permissions],
            expiresAt: s.expiresAt.toISOString(),
            ...(request.recheck && !recheck ? { recheckSkipped: "rate_limited" } : {}),
          }),
        });
        return {
          itemId: opened.item.id,
          workingCopy: opened.workingCopy,
          created: opened.created,
          sessionRef: opened.sessionRef,
          renewal: opened.renewal,
          session: { token: opened.result.token },
          expiresAt: opened.result.expiresAt,
        };
      } catch (err) {
        throw mapped(err);
      }
    },
    async save(principal, itemId, input, opts = {}) {
      try {
        return await saveWorkingCopy(deps, principal, itemId, input, {
          store: client,
          ...(opts.signal ? { signal: opts.signal } : {}),
          ...(opts.actorVerification ? { actorVerification: opts.actorVerification } : {}),
          log: (line) => log.log(line),
        });
      } catch (err) {
        throw mapped(err);
      }
    },
    async discard(principal, itemId, workingCopyId, discardOpts = {}) {
      try {
        await discardWorkingCopy(deps, principal, itemId, workingCopyId, {
          store: client,
          ...(discardOpts.actorVerification ? { actorVerification: discardOpts.actorVerification } : {}),
        });
      } catch (err) {
        throw mapped(err);
      }
    },
    async status(principal, itemId, workingCopyId, saveId = null) {
      return getWorkingCopyStatus(deps, principal, itemId, {
        provider: client.provider,
        workingCopyId,
        saveId,
      });
    },
    async openSession(request: ViewerSessionRequest): Promise<ViewerSessionGrant> {
      let permissions: readonly string[] = [];
      // Known once the item is read (accept); until then nothing can fail with a viewer error.
      let kind: DocumentViewerKind = "pdf";
      const recheck = recheckAllowed(request, "viewer");
      try {
        const opened = await openViewerDocument<DwsSession>(
          deps,
          request.principal,
          request.itemId,
          request.versionId,
          {
            store: client,
            maxDocuments: config.dwsMaxDocuments,
            // A copy is not evicted while a session issued on it may still be in use.
            protectOpenedWithinMs: config.dwsSessionTtlSeconds * 1000,
            // Per kind: PDF the PDF viewer's list, XLSX and DOCX their own (DWS_OFFICE_DATA_CLASSES).
            dataClasses: (item) => dwsDataClassesFor(item.kind, config.dwsOfficeDataClasses),
            recheck,
            ...(request.actorVerification ? { actorVerification: request.actorVerification } : {}),
            log: (line) => log.log(line),
            accept: (item) => {
              if (item.kind === "docx" && !(opts.allowDocx ?? true)) {
                throw invalid("docx items open in the Document Authoring viewer, not the DWS viewer");
              }
              if (!(DWS_VIEWER_KINDS as readonly string[]).includes(item.kind)) {
                throw invalid("only pdf, xlsx and docx items open in the document viewer");
              }
              kind = item.kind as DocumentViewerKind;
              // Always ["read"]: the route asks for `view` only, for every kind.
              permissions = sessionPermissions(item.role, request.purpose);
            },
            // After the data-class check, so an open breaker never hides a class refusal (and
            // its denied item.open); still before anything is reserved or sent to DWS.
            allowed: () => refuseWhileBroken(kind),
            session: (documentId) => createSession(documentId, permissions, "view"),
            auditDetail: (s) => ({
              provider: "dws",
              kind,
              purpose: request.purpose,
              permissions: [...permissions],
              expiresAt: s.expiresAt.toISOString(),
              ...(request.recheck && !recheck ? { recheckSkipped: "rate_limited" } : {}),
            }),
          },
        );
        return {
          kind,
          itemId: opened.item.id,
          versionId: opened.versionId,
          session: { token: opened.result.token },
          expiresAt: opened.result.expiresAt,
        };
      } catch (err) {
        if (err instanceof ViewerNotAllowedError) throw viewerNotAllowed(kind);
        // The message is the driver's: status and DWS's own error fields, redacted in `failure`.
        if (err instanceof ViewerProviderError) throw failure(err, kind);
        throw err;
      }
    },
  };
}
