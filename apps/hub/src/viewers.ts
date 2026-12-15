// The seam for the document viewers. A provider opens one version for one person and returns
// what that person's browser needs. In a Viewer edition, one provider (dws-viewer.ts) opens PDF,
// XLSX and DOCX read-only through the DWS Viewer: XLSX as the plan's "view-only, original
// preserved" viewer, DOCX until a Document Authoring viewer exists. `viewerStatuses` reports each viewer honestly as ready, not configured (a key is
// missing) or not implemented (the keys are there, the integration is not); the `/api/config`
// contract does not change.

import type {
  Principal,
  SavedWorkingCopy,
  SaveWorkingCopyInput,
  ShareActorVerification,
  WorkingCopyStatus,
  WorkingCopyView,
} from "@artifact-hub/core";
import type { Config } from "./config.js";

export type DocumentViewerKind = "pdf" | "docx" | "xlsx";

/**
 * What the session is for. The version viewer's route always asks for `view`, whatever the
 * caller sends. `edit` is only ever asked for by PdfMarkupProvider, on an item's working copy.
 */
export type ViewerPurpose = "view" | "edit";

/**
 * What a provider needs to open one version for one person. The access check, the person's
 * effective role and the `item.open` audit row are the provider's (through core, as for the
 * HTML render), so the request carries the principal, not a role worked out beforehand.
 */
export interface ViewerSessionRequest {
  principal: Principal;
  itemId: string;
  /** null: the item's current version. */
  versionId: string | null;
  purpose: ViewerPurpose;
  /**
   * The browser could not load the document last time: the provider may check (at most once per
   * person, item and kind of copy per RECHECK_INTERVAL_MS, dws-viewer.ts) whether its copy still exists before the
   * session, and upload again only if it does not. It never skips the access check, the kind
   * check or the audit row, and cannot by itself cause an upload.
   */
  recheck?: boolean;
  actorVerification?: ShareActorVerification;
}

/**
 * What the browser receives to open the viewer: scoped to one person and one document, short
 * lived, and never the server's API key or licence (ARCHITECTURE.md "Permissions").
 */
export interface ViewerSessionGrant {
  kind: DocumentViewerKind;
  itemId: string;
  versionId: string;
  /** Provider-specific, opaque to the hub and safe to hand to the browser (for DWS: `{ token }`). */
  session: Record<string, unknown>;
  expiresAt: Date;
}

export interface DocumentViewerProvider {
  readonly kind: DocumentViewerKind;
  openSession(request: ViewerSessionRequest): Promise<ViewerSessionGrant>;
}

/** What the browser receives to open the editor on an item's working copy. */
export interface EditSessionGrant {
  itemId: string;
  workingCopy: WorkingCopyView;
  /** True when this request created the working copy. */
  created: boolean;
  /** This session's reference, sent back to renew it. */
  sessionRef: string;
  /** Recorded as a renewal of the session the request named. */
  renewal: boolean;
  /** For DWS: `{ token }`. Never stored, never logged. */
  session: Record<string, unknown>;
  expiresAt: Date;
}

/** PDF markup on working copies. People only; the routes refuse agent tokens. */
export interface PdfMarkupProvider {
  openEditSession(request: {
    principal: Principal;
    itemId: string;
    recheck?: boolean;
    /** The browser says its session expired, naming it (a claim; core decides). */
    renewal?: { sessionRef: string; workingCopyId?: string | null } | null;
    actorVerification?: ShareActorVerification;
  }): Promise<EditSessionGrant>;
  /** `signal`: the request's; a save not yet recorded stops when the client goes away. */
  save(
    principal: Principal,
    itemId: string,
    input: SaveWorkingCopyInput,
    opts?: { signal?: AbortSignal; actorVerification?: ShareActorVerification },
  ): Promise<SavedWorkingCopy>;
  discard(
    principal: Principal,
    itemId: string,
    workingCopyId: string,
    opts?: { actorVerification?: ShareActorVerification },
  ): Promise<void>;
  /** The item's working copy as the hub records it (no call to the provider). */
  status(
    principal: Principal,
    itemId: string,
    workingCopyId: string | null,
    saveId?: string | null,
  ): Promise<WorkingCopyStatus>;
}

/** The providers wired into the hub (DWS handles PDF, DOCX read-only, and XLSX read-only). */
export interface ViewerProviders {
  pdf?: DocumentViewerProvider;
  /** With the PDF viewer: markup on working copies. */
  pdfMarkup?: PdfMarkupProvider;
  docx?: DocumentViewerProvider;
  xlsx?: DocumentViewerProvider;
}

export type ViewerStatus =
  | { status: "ready"; provider?: "dws" }
  | { status: "not_configured"; missing: string[] }
  | { status: "not_implemented"; message: string };

export const NOT_IMPLEMENTED_MESSAGE = "the viewer integration is built in a later slice";

/**
 * The provider that opens a version of any document kind in the browser. One provider serves
 * every kind today; the route cannot know the item's kind before the provider's access check,
 * so a kind the provider does not serve is refused inside it.
 */
export function sessionProvider(providers: ViewerProviders): DocumentViewerProvider | undefined {
  return providers.pdf ?? providers.xlsx ?? providers.docx;
}

/** The status of every viewer, intersected with keys, providers, and the built web edition. */
export function viewerStatuses(
  config: Pick<Config, "dwsApiKeyConfigured">,
  providers: ViewerProviders = {},
  webEdition: { nutrientViewers: boolean } = { nutrientViewers: false },
): Record<"html" | DocumentViewerKind, ViewerStatus> {
  if (!webEdition.nutrientViewers) {
    // Keep the existing API reason code for clients. It is not a runtime setup instruction.
    return {
      html: { status: "ready" },
      pdf: { status: "not_configured", missing: ["INCLUDE_NUTRIENT_VIEWERS"] },
      docx: { status: "not_configured", missing: ["INCLUDE_NUTRIENT_VIEWERS"] },
      xlsx: { status: "not_configured", missing: ["INCLUDE_NUTRIENT_VIEWERS"] },
    };
  }
  const dwsStatus = (kind: DocumentViewerKind): ViewerStatus => {
    if (!config.dwsApiKeyConfigured) return { status: "not_configured", missing: ["DWS_API_KEY"] };
    if (providers[kind]) return { status: "ready", provider: "dws" };
    return { status: "not_implemented", message: NOT_IMPLEMENTED_MESSAGE };
  };
  return {
    html: { status: "ready" },
    pdf: dwsStatus("pdf"),
    docx: dwsStatus("docx"),
    xlsx: dwsStatus("xlsx"),
  };
}
