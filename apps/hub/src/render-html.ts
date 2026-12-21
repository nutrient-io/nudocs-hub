import { Worker } from "node:worker_threads";
import { type PreparedArtifact, type prepareArtifactHtml, StaticSanitiseError } from "@artifact-hub/sandbox";

type RenderOptions = Parameters<typeof prepareArtifactHtml>[1];
type RenderReply =
  | { status: "ready"; result: PreparedArtifact }
  | { status: "refused" | "output_limit" | "worker_error" };

type RenderFailure =
  | "busy"
  | "queue_timeout"
  | "timeout"
  | "memory"
  | "input_limit"
  | "output_limit"
  | "worker_error";

export class HtmlRenderError extends Error {
  constructor(readonly reason: RenderFailure = "worker_error") {
    super("HTML preview unavailable");
    this.name = "HtmlRenderError";
  }
}

// No access decisions or reader-specific metadata are shared. The sandbox returns
// only deterministic HTML and a flat report. Each caller still rechecks access,
// creates its own audit record and wraps the result for its own reader.
interface RenderScope {
  orgId: string;
  itemId: string;
  versionId: string;
  dataClass: string;
  audience: "member" | "guest";
}

interface Job {
  document?: string;
  key?: string;
  html: string;
  options: RenderOptions;
  controller: AbortController;
  readers: Set<(result: PreparedArtifact | Error) => void>;
  timer?: ReturnType<typeof setTimeout>;
}

// Reserve original byte lengths before blob I/O, including readers joining an
// existing job. This bounds concurrent input, not worker heap or response bytes.
const MAX_READER_BYTES = 64 * 1024 * 1024;
let readerBytes = 0;

// Waiting for an input slot holds only metadata. Keep this queue independent
// of the single worker and never hold a database transaction while waiting.
const admissions = new Set<() => void>();

function claim(size: number) {
  readerBytes += size;
  return () => {
    readerBytes -= size;
    for (const admit of admissions) admit();
  };
}

export async function reservePreviewInput(size: number, signal?: AbortSignal): Promise<() => void> {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_READER_BYTES) {
    throw new HtmlRenderError("input_limit");
  }
  if (readerBytes + size <= MAX_READER_BYTES) return claim(size);
  if (admissions.size >= MAX_WAITING) throw new HtmlRenderError("busy");
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new HtmlRenderError("queue_timeout"));
    }, 10_000);
    function cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      admissions.delete(admit);
    }
    function cancel() {
      cleanup();
      reject(signal?.reason);
    }
    function admit() {
      if (readerBytes + size > MAX_READER_BYTES) return;
      cleanup();
      resolve(claim(size));
    }
    admissions.add(admit);
    signal?.addEventListener("abort", cancel, { once: true });
  });
}

// Queue accounting is separate. Shared jobs hold only one decoded input.
const MAX_WAITING = 64;
const MAX_QUEUED_PER_ITEM = 2;
const MAX_WAITING_CHARS = 16 * 1024 * 1024;
const MAX_WAIT_MS = 15_000;
const MAX_RUN_MS = 10_000;
let active: Job | undefined;
let readers = 0;
let queuedChars = 0;
const waiting = new Set<Job>();

function dequeue(job: Job) {
  if (!waiting.delete(job)) return;
  clearTimeout(job.timer);
  queuedChars -= job.html.length;
}

function subscribe(job: Job, signal?: AbortSignal): Promise<PreparedArtifact> {
  return new Promise((resolve, reject) => {
    const done = (result: PreparedArtifact | Error) => {
      signal?.removeEventListener("abort", cancel);
      job.readers.delete(done);
      readers--;
      if (signal?.aborted) reject(signal.reason);
      else if (result instanceof Error) reject(result);
      else resolve({ ...result, report: { ...result.report } });
    };
    const cancel = () => {
      // The final reader of a running job waits for worker termination. Other
      // readers can leave immediately without interrupting a shared render.
      if (job === active && job.readers.size === 1) {
        job.controller.abort();
        return;
      }
      done(new HtmlRenderError());
      if (!job.readers.size) dequeue(job);
    };
    readers++;
    job.readers.add(done);
    signal?.addEventListener("abort", cancel, { once: true });
  });
}

async function run(job: Job) {
  active = job;
  try {
    const result = await render(job);
    for (const done of job.readers) done(result);
  } catch (err) {
    const error =
      err instanceof StaticSanitiseError || err instanceof HtmlRenderError ? err : new HtmlRenderError();
    for (const done of job.readers) done(error);
  } finally {
    active = undefined;
    // Keep FIFO order except when the previous item has another job at the head.
    const next =
      [...waiting].find((other) => other.document !== job.document) ?? waiting.values().next().value;
    if (next) {
      dequeue(next);
      void run(next);
    }
  }
}

async function render(job: Job): Promise<PreparedArtifact> {
  const { html, options } = job;
  const deadline = AbortSignal.timeout(MAX_RUN_MS);
  const stop = AbortSignal.any([job.controller.signal, deadline]);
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
    job.key = undefined; // Do not join a completed job while its worker terminates.
    // An expired job keeps the slot until its isolate has actually stopped.
    await worker.terminate();
  }
}

/** Only the sandbox may produce displayable HTML. Never return the input on worker failure. */
export async function prepareHubHtml(
  html: string,
  options: RenderOptions,
  signal?: AbortSignal,
  scope?: RenderScope,
): Promise<PreparedArtifact> {
  signal?.throwIfAborted();
  if (readers >= MAX_WAITING + 1 || waiting.size >= MAX_WAITING) throw new HtmlRenderError("busy");
  // Snapshot the options before queuing. Compare the original string separately
  // rather than allocating a serialized copy of a multi-megabyte input.
  const snapshot = structuredClone(options);
  const document = scope && JSON.stringify([scope.orgId, scope.itemId]);
  const key = scope && JSON.stringify([document, scope.versionId, scope.dataClass, scope.audience, snapshot]);
  if (key && active) {
    let variants = 0;
    let itemReaders = 0;
    let matching: Job | undefined;
    for (const job of [active, ...waiting]) {
      if (job.document !== document) continue;
      itemReaders += job.readers.size;
      if (job !== active) variants++;
      if (job.key === key && job.html === html && !job.controller.signal.aborted) matching = job;
    }
    // Reserve at least one reader slot for another document, even during a burst.
    if (itemReaders >= MAX_WAITING) throw new HtmlRenderError("busy");
    if (matching) return subscribe(matching, signal);
    if (variants >= MAX_QUEUED_PER_ITEM) throw new HtmlRenderError("busy");
  }
  if (active && queuedChars + html.length > MAX_WAITING_CHARS) throw new HtmlRenderError("busy");
  const job: Job = {
    document,
    key,
    html,
    options: snapshot,
    controller: new AbortController(),
    readers: new Set(),
  };
  const result = subscribe(job, signal);
  if (active) {
    waiting.add(job);
    queuedChars += html.length;
    job.timer = setTimeout(() => {
      dequeue(job);
      for (const done of job.readers) done(new HtmlRenderError("queue_timeout"));
    }, MAX_WAIT_MS);
  } else {
    void run(job);
  }
  return result;
}
