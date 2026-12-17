// A producer of renditions: derived views of one version (Markdown or plain text an agent can
// read, a PDF snapshot, a cover image; docs/ARCHITECTURE.md, "Versions and renditions"). The
// hub stores what a producer returns as a blob and records it in `renditions`
// (services/renditions.ts); the producer only turns bytes into bytes.
//
// The seam assumes nothing about who serves renditions. Which DWS API and which key do it is
// not known yet (a Viewer API key may be able to call the Viewer API's build endpoint; a
// Processor API key is the other route), so a producer names itself and its version, and the
// rows it makes are keyed by both: a second producer, or a new version of one, builds its own
// rows beside the old ones and never reads theirs.

import type { ViewerProviderErrorKind } from "../viewerstore/types.js";

/** What a rendition is for. Stored in `renditions.kind`. */
export const RENDITION_KINDS = ["markdown", "text", "pdf", "cover"] as const;
export type RenditionKind = (typeof RENDITION_KINDS)[number];

/** The item kinds (the `item_kind` enum), repeated here so the seam does not import a service. */
export type RenditionSourceKind = "html" | "pdf" | "docx" | "xlsx";

/** One version's original bytes, as the producer receives them. */
export interface RenditionInput {
  /** The version's `original` blob. Never modified by the producer. */
  bytes: Uint8Array;
  /** The blob's media type, as it was published. */
  mediaType: string;
  /** The item's kind. */
  itemKind: RenditionSourceKind;
  /** The rendition asked for. */
  kind: RenditionKind;
  /** Aborted when the hub cancels the build (it is stopping). A producer that can, stops then. */
  signal?: AbortSignal;
}

export interface RenditionOutput {
  bytes: Uint8Array;
  /** For example `text/markdown; charset=utf-8`. */
  mediaType: string;
  /** True when the producer cut its output (its own size cap). Stored, and reported on every read. */
  truncated?: boolean;
}

export interface RenditionProducer {
  /** Recorded in `renditions.producer`, for example `fake` or `dws_processor`. */
  readonly producer: string;
  /**
   * Recorded in `renditions.producer_version`. Change it when the output for the same bytes
   * would change; versions are then built again, lazily, under the new value.
   */
  readonly producerVersion: string;
  /**
   * True when `produce` sends the bytes off the hub (to a vendor). The store then writes an
   * allowed `rendition.build` (`result: dispatched`) before the call, so the transfer is on record
   * even when the outcome never is (the hub stopped or died mid-call).
   */
  readonly external?: boolean;
  /**
   * Whether this producer can make `kind` from an item of `itemKind`. Asked before anything is
   * claimed or sent, so an unsupported pair costs nothing.
   */
  supports(itemKind: RenditionSourceKind, kind: RenditionKind): boolean;
  /**
   * Optional local capacity gate. Run the build with an admitted producer, or return
   * undefined without calling the build when busy. This lets the store wait before
   * fetching the original bytes, without charging an attempt or backing off.
   */
  withCapacity?<T>(
    build: (produce: RenditionProducer["produce"]) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | undefined>;
  /**
   * Makes the rendition. Called with no transaction and no database connection held. Throws
   * RenditionProducerError (or ViewerProviderError, from a DWS client shared with the viewer)
   * when it fails; any other error is treated as `unavailable`. Every call may be metered, so
   * the hub calls it once per claimed attempt and backs off after a failure.
   */
  produce(input: RenditionInput): Promise<RenditionOutput>;
}

/**
 * Why a producer call failed: the viewer provider's classes (viewerstore/types.ts) without
 * `missing`, which has no meaning for a call that is given the bytes.
 * - `auth`: the key was refused, or may not do this;
 * - `quota`: a plan limit;
 * - `rejected`: the producer refused these bytes (they will not change: a long backoff);
 * - `config`: the hub is configured wrongly for the producer;
 * - `unavailable`: network failure, timeout, 5xx, or an answer that cannot be read.
 */
export type RenditionProducerErrorKind = Exclude<ViewerProviderErrorKind, "missing">;

/**
 * A producer call that failed. The message names what failed and the producer's own error code
 * or message (cut short); it never contains a key, a token or a fragment of either, and never
 * the document's bytes or text. It is stored in `renditions.last_error`.
 */
export class RenditionProducerError extends Error {
  constructor(
    readonly producer: string,
    readonly kind: RenditionProducerErrorKind,
    readonly status: number | null,
    message: string,
  ) {
    super(message);
    this.name = "RenditionProducerError";
  }
}
