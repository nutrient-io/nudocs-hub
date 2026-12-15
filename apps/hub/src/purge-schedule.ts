// The scheduled general blob purge, in-process, and the working-copy re-key sweep that runs
// beside it (startRekeySweep, below). Each hub process runs `run` (in production
// `scheduledPurgeRun`: the deleted-item comment and page-data sweeps, then `purgePendingBlobs` with no `ids`
// and the viewer-document steps) every `intervalMs`, which is what expires the upload
// reservation of a process that died mid-upload and retries deferred or failed purges.
//
// - A setTimeout chain, never setInterval: the next run is armed only after the previous one
//   settled, so at most one run is in flight per process. Runs on several machines may
//   overlap; the purge is safe to run concurrently with itself (services/purge.ts).
// - The first run waits a random part of one interval, so machines started by the same deploy
//   do not run in lockstep.
// - A failed run is logged (message only) and the next one is armed as usual.
// - Timers are unref()ed: the loop never keeps the process alive.
// - stop() clears the timer, aborts the in-flight run's signal (the purge stops between rows)
//   and resolves once that run settled. No run starts after stop().
//
// No hono or config imports, so the loop is unit-testable on its own.

import type {
  DeletedItemCommentPurgeResult,
  DeletedItemPageDataPurgeResult,
  PurgeResult,
} from "@artifact-hub/core";

/** What one scheduled run reports: the blob purge's counts, and each sweep's when it ran. */
export type PurgeRunResult = PurgeResult & {
  deletedItemComments?: DeletedItemCommentPurgeResult;
  deletedItemPageData?: DeletedItemPageDataPurgeResult;
};

export interface PurgeScheduleOptions {
  /** Milliseconds between the end of one run and the start of the next; 0 disables the schedule. */
  intervalMs: number;
  /** One general purge run. Production: `scheduledPurgeRun` (server.ts). */
  run: (signal: AbortSignal) => Promise<PurgeRunResult>;
  /** Default console.log. */
  log?: (line: string) => void;
  /** Default console.error. */
  logError?: (line: string) => void;
  /** Default Math.random; the first run waits random() * intervalMs. */
  random?: () => number;
}

export interface PurgeSchedule {
  /** Idempotent. Resolves when the in-flight run (if any) has settled. */
  stop(): Promise<void>;
}

/** Longest error message logged for a failed run. */
export const MAX_PURGE_ERROR_LENGTH = 500;
/** setTimeout fires at once for longer delays, which would turn the chain into a busy loop. */
const MAX_TIMER_MS = 2_147_483_647;

export const PURGE_DISABLED_LINE = "hub: scheduled blob purge disabled (PURGE_INTERVAL_SECONDS=0)";

const seconds = (ms: number) => Math.round(ms / 100) / 10;

/**
 * The one line logged after each successful run. The comment sweep's counts follow the blob
 * purge's when the sweep ran (it is skipped when the run was already aborted, and its failure
 * is logged on its own line).
 */
export function formatPurgeRun(r: PurgeRunResult, elapsedMs: number): string {
  const c = r.deletedItemComments;
  const comments = c
    ? ` deletedItemThreads=${c.threadsDeleted} deletedItemComments=${c.commentsDeleted}`
    : "";
  // The page-data sweep's count only when it removed something: most runs find nothing there.
  const p = r.deletedItemPageData;
  const pageData = p
    ? [
        p.capabilityGrantsDeleted > 0 ? ` deletedItemCapabilityGrants=${p.capabilityGrantsDeleted}` : "",
        p.stateKeysDeleted > 0 ? ` deletedItemStateKeys=${p.stateKeysDeleted}` : "",
        p.stateRevisionsDeleted > 0 ? ` deletedItemStateRevisions=${p.stateRevisionsDeleted}` : "",
        p.filesDeleted > 0 ? ` deletedItemFiles=${p.filesDeleted}` : "",
        p.fileRevisionsDeleted > 0 ? ` deletedItemFileRevisions=${p.fileRevisionsDeleted}` : "",
        p.blobsPurged > 0 ? ` deletedItemFileBlobsPurged=${p.blobsPurged}` : "",
      ].join("")
    : "";
  return `hub: purge run: attempted=${r.attempted} completed=${r.completed} bytesDeleted=${r.bytesDeleted} stillReferenced=${r.stillReferenced} failed=${r.failed} deferred=${r.deferred}${comments}${pageData} (${elapsedMs} ms)`;
}

export interface ScheduledPurgeSteps {
  /** The deleted-item comment sweep. Production: `purgeDeletedItemComments(deps, { signal })`. */
  sweepComments: (signal: AbortSignal) => Promise<DeletedItemCommentPurgeResult>;
  /**
   * The deleted-item page-data sweep (capability approvals and state a deleted item kept).
   * Production: `purgeDeletedItemPageData(deps, { signal })`.
   */
  sweepPageData?: (signal: AbortSignal) => Promise<DeletedItemPageDataPurgeResult>;
  /** The blob purge and what follows it. Production: `purgePendingBlobs`, then the viewer-document steps. */
  purgeBlobs: (signal: AbortSignal) => Promise<PurgeResult>;
  /** Default console.error. */
  logError?: (line: string) => void;
}

/**
 * One scheduled run: the comment sweep and the page-data sweep first, then the blob purge.
 * Each sweep's failure is caught and logged (the message only, on one line), so a failure in
 * any part never keeps the others from running: a blob purge that throws fails the run as before,
 * after the sweeps have done their work. Nothing starts once `signal` is aborted (except that the
 * blob purge, which honours the signal itself, still returns its counts).
 */
export async function scheduledPurgeRun(
  signal: AbortSignal,
  steps: ScheduledPurgeSteps,
): Promise<PurgeRunResult> {
  const logError = steps.logError ?? ((line: string) => console.error(line));
  let deletedItemComments: DeletedItemCommentPurgeResult | undefined;
  if (!signal.aborted) {
    try {
      deletedItemComments = await steps.sweepComments(signal);
    } catch (err) {
      logError(`hub: deleted-item comment sweep failed: ${purgeErrorMessage(err)}`);
    }
  }
  let deletedItemPageData: DeletedItemPageDataPurgeResult | undefined;
  if (steps.sweepPageData && !signal.aborted) {
    try {
      deletedItemPageData = await steps.sweepPageData(signal);
    } catch (err) {
      logError(`hub: deleted-item page-data sweep failed: ${purgeErrorMessage(err)}`);
    }
  }
  const result = await steps.purgeBlobs(signal);
  return {
    ...result,
    ...(deletedItemComments ? { deletedItemComments } : {}),
    ...(deletedItemPageData ? { deletedItemPageData } : {}),
  };
}

/** The message of whatever a run threw, on one line, at most MAX_PURGE_ERROR_LENGTH characters. Never throws. */
export function purgeErrorMessage(err: unknown): string {
  let message: string;
  try {
    message = err instanceof Error ? String(err.message) : String(err);
  } catch {
    message = "(unprintable error)";
  }
  return message.replace(/\s*[\r\n]+\s*/g, " ").slice(0, MAX_PURGE_ERROR_LENGTH);
}

export function startPurgeSchedule(opts: PurgeScheduleOptions): PurgeSchedule {
  const log = opts.log ?? ((line: string) => console.log(line));
  const logError = opts.logError ?? ((line: string) => console.error(line));
  const { intervalMs } = opts;
  if (!Number.isInteger(intervalMs) || intervalMs < 0 || intervalMs > MAX_TIMER_MS) {
    throw new RangeError(`purge interval must be an integer from 0 to ${MAX_TIMER_MS} ms`);
  }
  if (intervalMs === 0) {
    log(PURGE_DISABLED_LINE);
    return { stop: async () => {} };
  }

  const firstDelayMs = (opts.random ?? Math.random)() * intervalMs;
  log(`hub: blob purge every ${seconds(intervalMs)} s, first run in ${seconds(firstDelayMs)} s`);
  return startTimerChain(firstDelayMs, intervalMs, async (signal) => {
    const started = Date.now();
    try {
      const result = await opts.run(signal);
      log(formatPurgeRun(result, Date.now() - started));
    } catch (err) {
      logError(`hub: purge run failed: ${purgeErrorMessage(err)}`);
    }
  });
}

/**
 * The timer chain both schedules use: `runOnce` after `firstDelayMs`, then the next run armed
 * only once a run settled, so one process never has two in flight: `intervalMs` after it settled,
 * or with `fromStart`, `intervalMs` after it started (at once if it took longer), so a slow run
 * adds no idle interval. `runOnce` must not reject. Timers are unref()ed. stop() clears the
 * timer, aborts the in-flight run's signal and resolves once that run settled; no run starts
 * after it.
 */
function startTimerChain(
  firstDelayMs: number,
  intervalMs: number,
  runOnce: (signal: AbortSignal) => Promise<void>,
  opts: { fromStart?: boolean } = {},
): PurgeSchedule {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<void> | undefined;
  let stopped = false;

  const arm = (delayMs: number): void => {
    if (stopped) return; // stop() was called, possibly while the run that just settled was in flight
    timer = setTimeout(fire, delayMs);
    timer.unref();
  };

  function fire(): void {
    timer = undefined;
    const started = Date.now();
    // The next run is armed only once this one has settled: never two in flight.
    inFlight = runOnce(controller.signal).finally(() => {
      inFlight = undefined;
      arm(opts.fromStart ? Math.max(0, intervalMs - (Date.now() - started)) : intervalMs);
    });
  }

  arm(firstDelayMs);

  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      timer = undefined;
      controller.abort();
      await inFlight;
    },
  };
}

/** How often each hub process retries what access removal left undone. */
export const REKEY_SWEEP_INTERVAL_MS = 60_000;

export interface RekeySweepOptions {
  /** Default REKEY_SWEEP_INTERVAL_MS. Never 0: this sweep does not follow PURGE_INTERVAL_SECONDS. */
  intervalMs?: number;
  /** One sweep. Production: core `sweepWorkingCopyRekeys` (server.ts). Returns a line to log, or null. */
  run: (signal: AbortSignal) => Promise<string | null>;
  /** Default console.log. */
  log?: (line: string) => void;
  /** Default console.error. */
  logError?: (line: string) => void;
  /** Default Math.random; the first run waits random() * intervalMs. */
  random?: () => number;
}

/**
 * The working-copy re-key sweep (review of #25): every minute, also when the scheduled purge
 * is off (PURGE_INTERVAL_SECONDS=0), so a re-key the sharing request stopped waiting for, or
 * that a process died in, is finished without the purge. Same timer rules as the purge, except
 * that the minute counts from each run's start, so a slow run does not push the next retry a
 * further minute out; a run logs a line only when it did something, and a failed run is logged
 * and the next one armed.
 */
export function startRekeySweep(opts: RekeySweepOptions): PurgeSchedule {
  const log = opts.log ?? ((line: string) => console.log(line));
  const logError = opts.logError ?? ((line: string) => console.error(line));
  const intervalMs = opts.intervalMs ?? REKEY_SWEEP_INTERVAL_MS;
  if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > MAX_TIMER_MS) {
    throw new RangeError(`re-key sweep interval must be an integer from 1 to ${MAX_TIMER_MS} ms`);
  }
  const firstDelayMs = (opts.random ?? Math.random)() * intervalMs;
  log(
    `hub: pdf working copy re-key sweep every ${seconds(intervalMs)} s, first run in ${seconds(firstDelayMs)} s`,
  );
  return startTimerChain(
    firstDelayMs,
    intervalMs,
    async (signal) => {
      try {
        const line = await opts.run(signal);
        if (line) log(line);
      } catch (err) {
        logError(`hub: pdf working copy re-key sweep failed: ${purgeErrorMessage(err)}`);
      }
    },
    { fromStart: true },
  );
}
