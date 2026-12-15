// An external viewer service that holds copies of version bytes so a browser viewer can open
// them (DWS Viewer API for PDFs). The hub treats the provider's copy as a cache of bytes it
// already has (services/viewer-documents.ts): it can be deleted and uploaded again at any time.

/** Why a provider call failed. Only `missing` means "the document does not exist". */
export type ViewerProviderErrorKind =
  /** The document does not exist at the provider. */
  | "missing"
  /** The key was refused (401), or the key is not allowed to do this (403). */
  | "auth"
  /** A plan limit: stored documents, uploads or sessions. */
  | "quota"
  /** The provider refused the request as malformed (another 4xx). On upload: it refused the bytes. */
  | "rejected"
  /**
   * The hub is configured wrongly for this provider, found from the provider's answer (a DWS
   * session for a Document Engine that DWS_DOCUMENT_ENGINE_ORIGINS does not list). Only a change
   * of configuration, and so a restart, can fix it.
   */
  | "config"
  /** Network failure, timeout, 5xx, or an answer that cannot be read. */
  | "unavailable";

/**
 * A provider call that failed. The message names the operation, the HTTP status and the
 * provider's own error code or message (cut short); it never contains the API key, a session
 * token or a fragment of either (drivers redact them), and never a document's bytes.
 */
export class ViewerProviderError extends Error {
  constructor(
    readonly provider: string,
    readonly operation: string,
    readonly kind: ViewerProviderErrorKind,
    readonly status: number | null,
    message: string,
  ) {
    super(message);
    this.name = "ViewerProviderError";
  }
}

/** One document in the provider's listing. */
export interface ProviderDocument {
  id: string;
  /** The provider's creation time, when the listing gives one. */
  createdAt: Date | null;
}

/**
 * The provider's list of stored documents, every page of it. `complete: false` means the pages
 * could not be read as one consistent list (too many pages, a repeated cursor, a document on two
 * pages, counts that changed or disagree): nothing may be concluded from it, neither "missing"
 * nor "unknown".
 */
export type ProviderListing =
  | { complete: true; documents: ProviderDocument[] }
  | { complete: false; reason: string; documents: ProviderDocument[] };

export interface ViewerDocumentStore {
  /** Short name recorded in viewer_documents.provider, e.g. `dws`. */
  readonly provider: string;
  /** Uploads the bytes as a new document and returns the provider's id for it. */
  upload(bytes: Uint8Array, mediaType: string): Promise<string>;
  /**
   * Deletes the document. Returns true when it was deleted, false when the provider says it does
   * not exist. Every other failure throws ViewerProviderError.
   */
  delete(externalId: string): Promise<boolean>;
  /** Every stored document (following the provider's pages). Throws ViewerProviderError when it cannot be read. */
  list(): Promise<ProviderListing>;
}

/**
 * A provider that can also give back what an editor made of a document (PDF markup). Both
 * reads use the API key, not a session, and throw ViewerProviderError `missing` when the
 * document does not exist.
 */
export interface WorkingCopyStore extends ViewerDocumentStore {
  /**
   * The document as a PDF with its annotations and form values written in, not flattened.
   * `signal` ends the request early (a save whose caller went away or ran out of time).
   */
  exportPdf(externalId: string, opts?: { signal?: AbortSignal }): Promise<Uint8Array>;
  /** The document's Instant JSON (annotations, form values, pdfId), as the provider sends it. */
  instantJson(externalId: string, opts?: { signal?: AbortSignal }): Promise<Uint8Array>;
}
