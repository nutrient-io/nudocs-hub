import { prepareArtifactHtml, StaticSanitiseError } from "../../packages/sandbox/src/index.ts";
import { DATA_CLASSES } from "../../packages/core/src/services/items.ts";
import {
  capUtf8, convertHtml, HTML_MARKDOWN_MAX_OUTPUT_BYTES,
  HTML_MARKDOWN_PRODUCER, HTML_MARKDOWN_PRODUCER_VERSION,
} from "../../packages/core/src/renditions/html-markdown.ts";
import { RenditionProducerError } from "../../packages/core/src/renditions/types.ts";

// Workers isolate CPU and heap limits replace Node worker_threads. Parse small reports
// synchronously, without awaiting, running scripts or sharing document data across requests.
export const MAX_HTML_BYTES = 256 * 1024;

export class HtmlRenderError extends Error {
  constructor(reason = "worker_error") {
    super("HTML preview unavailable");
    this.name = "HtmlRenderError";
    this.reason = reason;
  }
}

// Reserve before R2 access. Share only counters within an isolate, never
// queue a request on another request's promise or keep document data here.
const MAX_READER_BYTES = 4 * 1024 * 1024;
const MAX_READERS = 64;
let readerBytes = 0;
let readers = 0;

export async function reservePreviewInput(size, signal) {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_HTML_BYTES) {
    throw new HtmlRenderError("input_limit");
  }
  if (readers >= MAX_READERS || readerBytes + size > MAX_READER_BYTES) {
    throw new HtmlRenderError("busy");
  }
  readers++;
  readerBytes += size;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    readers--;
    readerBytes -= size;
  };
}

export async function prepareHubHtml(html, options, signal) {
  signal?.throwIfAborted();
  if (new TextEncoder().encode(html).byteLength > MAX_HTML_BYTES) throw new HtmlRenderError("input_limit");
  try {
    const result = prepareArtifactHtml(html, options);
    if (result.html.length > 2 * 1024 * 1024) throw new HtmlRenderError("output_limit");
    return result;
  } catch (err) {
    if (err instanceof StaticSanitiseError || err instanceof HtmlRenderError) throw err;
    throw new HtmlRenderError();
  }
}

const producer = {
  producer: HTML_MARKDOWN_PRODUCER,
  producerVersion: HTML_MARKDOWN_PRODUCER_VERSION,
  supports: (itemKind, kind) => itemKind === "html" && kind === "markdown",
  async produce({ bytes, signal }) {
    signal?.throwIfAborted();
    try {
      if (bytes.byteLength > MAX_HTML_BYTES) throw new Error();
      const { markdown: full, tableCut } = convertHtml(new TextDecoder().decode(bytes));
      const markdown = capUtf8(full, HTML_MARKDOWN_MAX_OUTPUT_BYTES);
      return {
        bytes: new TextEncoder().encode(markdown),
        mediaType: "text/markdown; charset=utf-8",
        ...(markdown !== full || tableCut ? { truncated: true } : {}),
      };
    } catch {
      throw new RenditionProducerError(HTML_MARKDOWN_PRODUCER, "rejected", null, "HTML conversion refused");
    }
  },
};
export const routes = [{ producer, dataClasses: DATA_CLASSES }];
