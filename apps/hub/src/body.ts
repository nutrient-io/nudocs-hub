// Request bodies are read with a hard byte limit. A declared Content-Length over the limit is
// refused before reading anything; otherwise the stream is consumed chunk by chunk and
// cancelled as soon as the running total passes the limit. Nothing unbounded is buffered.

import { HttpError, invalid, tooLarge } from "./errors.js";

/** The read of a body was cancelled by its signal (a deadline, a client that went away). Never parsed. */
export class BodyReadAborted extends Error {
  constructor() {
    super("the read of the request body was aborted");
    this.name = "BodyReadAborted";
  }
}

/**
 * Reads a body of at most `maxBytes`. With `signal`, the read is cancelled when it aborts (the
 * stream is cancelled, a read waiting for bytes ends) and BodyReadAborted is thrown: an aborted
 * read is never handed on.
 */
export async function readBodyLimited(
  req: Request,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const declared = req.headers.get("content-length");
  if (declared !== null) {
    if (!/^\d+$/.test(declared.trim())) throw invalid("invalid Content-Length");
    if (Number(declared) > maxBytes) throw tooLarge();
  }
  if (signal?.aborted) throw new BodyReadAborted();
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const onAbort = () => {
    reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal?.aborted) throw new BodyReadAborted();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        // Started, not awaited: a stream whose cancel never settles must not keep the refusal
        // (and the work behind it) pending.
        void reader.cancel().catch(() => {});
        throw tooLarge();
      }
      chunks.push(value);
    }
  } catch (err) {
    if (err instanceof HttpError || err instanceof BodyReadAborted) throw err;
    if (signal?.aborted) throw new BodyReadAborted();
    throw invalid("could not read the request body");
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export function mediaTypeOf(req: Request): string {
  return (req.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

/** Parses a bounded JSON body. */
export async function readJson(req: Request, maxBytes: number): Promise<unknown> {
  if (mediaTypeOf(req) !== "application/json") {
    throw new HttpError(415, "unsupported_media_type", "expected application/json");
  }
  const bytes = await readBodyLimited(req, maxBytes);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw invalid("body is not valid UTF-8");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw invalid("body is not valid JSON");
  }
}

/** Parses a bounded multipart/form-data body (the bytes are already capped by readBodyLimited). */
export async function readMultipart(req: Request, maxBytes: number): Promise<FormData> {
  const contentType = req.headers.get("content-type") ?? "";
  const bytes = await readBodyLimited(req, maxBytes);
  try {
    return await new Response(bytes, { headers: { "content-type": contentType } }).formData();
  } catch {
    throw invalid("body is not valid multipart/form-data");
  }
}
