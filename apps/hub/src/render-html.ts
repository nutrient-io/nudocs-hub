import { Worker } from "node:worker_threads";
import { type PreparedArtifact, type prepareArtifactHtml, StaticSanitiseError } from "@artifact-hub/sandbox";

type RenderOptions = Parameters<typeof prepareArtifactHtml>[1];
type RenderReply =
  | { status: "ready"; result: PreparedArtifact }
  | { status: "refused" | "output_limit" | "worker_error" };

type RenderFailure = "busy" | "queue_timeout" | "timeout" | "memory" | "output_limit" | "worker_error";

export class HtmlRenderError extends Error {
  constructor(readonly reason: RenderFailure = "worker_error") {
    super("HTML preview unavailable");
    this.name = "HtmlRenderError";
  }
}

// One active renderer per Hub process, independent of the Markdown workers. Waiting
// requests already hold decoded HTML, so bound both their count and total input size.
const MAX_WAITING = 64;
const MAX_WAITING_CHARS = 16 * 1024 * 1024;
const MAX_WAIT_MS = 15_000;
const MAX_RUN_MS = 10_000;
let busy = false;
let queuedChars = 0;
const waiting = new Set<() => void>();

function acquire(size: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (!busy) {
    busy = true;
    return Promise.resolve();
  }
  if (waiting.size >= MAX_WAITING || queuedChars + size > MAX_WAITING_CHARS) {
    throw new HtmlRenderError("busy");
  }
  queuedChars += size;
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      waiting.delete(ready);
      queuedChars -= size;
    };
    const ready = () => {
      cleanup();
      resolve();
    };
    const cancel = () => {
      cleanup();
      reject(new HtmlRenderError("queue_timeout"));
    };
    const timer = setTimeout(cancel, MAX_WAIT_MS);
    signal?.addEventListener("abort", cancel, { once: true });
    waiting.add(ready);
  });
}

async function render(html: string, options: RenderOptions, signal?: AbortSignal): Promise<PreparedArtifact> {
  const deadline = AbortSignal.timeout(MAX_RUN_MS);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  stop.throwIfAborted();
  const worker = new Worker(new URL("./render-html-worker.mjs", import.meta.url), {
    env: {},
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 320 },
    workerData: { html, options },
  });
  try {
    return await new Promise<PreparedArtifact>((resolve, reject) => {
      const stopped = () => reject(new HtmlRenderError("timeout"));
      worker.once("message", (reply: RenderReply) => {
        if (stop.aborted) return stopped();
        if (reply.status === "ready") return resolve(reply.result);
        if (reply.status === "refused" && options.mode === "static") {
          return reject(new StaticSanitiseError("HTML preview unavailable"));
        }
        reject(new HtmlRenderError(reply.status === "output_limit" ? "output_limit" : "worker_error"));
      });
      worker.once("error", (err: NodeJS.ErrnoException) => {
        reject(new HtmlRenderError(err.code === "ERR_WORKER_OUT_OF_MEMORY" ? "memory" : "worker_error"));
      });
      worker.once("exit", () => {
        stop.removeEventListener("abort", stopped);
        reject(new HtmlRenderError()); // No effect once a complete result arrived.
      });
      stop.addEventListener("abort", stopped, { once: true });
    });
  } finally {
    // An expired job keeps the slot until its isolate has actually stopped.
    await worker.terminate();
  }
}

/** Only the sandbox may produce displayable HTML. Never return the input on worker failure. */
export async function prepareHubHtml(
  html: string,
  options: RenderOptions,
  signal?: AbortSignal,
): Promise<PreparedArtifact> {
  try {
    await acquire(html.length, signal);
    try {
      return await render(html, options, signal);
    } finally {
      const next = waiting.values().next().value;
      if (next) next();
      else busy = false;
    }
  } catch (err) {
    signal?.throwIfAborted();
    if (err instanceof StaticSanitiseError || err instanceof HtmlRenderError) throw err;
    throw new HtmlRenderError();
  }
}
