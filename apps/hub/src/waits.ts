// The process-wide side of `wait` (HTTP GET /api/items/:id/comments/wait and the MCP `wait`
// tool): two bounds on concurrent waits, and the drain that ends every in-flight wait on
// shutdown. The waiting itself (polling, access re-checks, audit) is core's `waitForFeedback`.
//
// - At most `maxPerCaller` waits run at once for one caller in this process; one more is
//   refused with 429 `too_many_waits_for_caller` (`Retry-After`). The caller is the
//   narrowest stable identity the principal carries (`waitCallerKey`): the token for an agent
//   (the agent if the principal carries no token id), the person for a signed-in user. One
//   looping caller can then hold at most this many of the process's slots.
// - At most `maxConcurrent` waits run at once in this process; one more is refused with 503
//   `too_many_waits` (retriable, `Retry-After`). Each wait polls the database about once a
//   second, so the bound caps the load waits put on the pool.
// - The per-caller bound is checked first: a caller at its own bound is told what it can fix
//   (let one of its own waits finish), even when the process is full too; a retry in a few
//   seconds would not help it, since its own waits are what hold the slots.
// - Both counts are taken before the wait starts and released in one `finally`, so every exit
//   (an answer, an error, the caller's abort, the drain) gives the slots back. A caller's
//   entry is deleted when its count reaches zero, so the map holds only callers with a wait
//   in flight.
// - `drain()` (server.ts calls it on SIGTERM/SIGINT) aborts every in-flight wait, which answers
//   as a timeout at once, so waits do not hold the server open while it drains. A wait that
//   starts after the drain polls once and answers.
// - The caller's own signal (the HTTP request's, which aborts when the client disconnects)
//   ends that wait too, so an abandoned wait stops polling and frees its slots. Shown against
//   the real server with real sockets, for both surfaces, in test/wait-server.test.ts.
// - The poll interval and clock are injectable for tests.
// - A refusal is load shedding, not a fault: no error log line, no audit row.

import { type Principal, WAIT_POLL_INTERVAL_MS, type WaitClock } from "@artifact-hub/core";
import { HttpError } from "./errors.js";

/** Concurrent waits per process before `too_many_waits`. */
export const MAX_CONCURRENT_WAITS = 200;
/** Concurrent waits per caller (token, agent or person) in one process before `too_many_waits_for_caller`. */
export const MAX_CONCURRENT_WAITS_PER_CALLER = 10;
/** Seconds a refused wait is told to back off (`Retry-After`). */
export const WAIT_RETRY_AFTER_SECONDS = 5;

export interface WaitServiceOptions {
  maxConcurrent?: number;
  maxPerCaller?: number;
  pollIntervalMs?: number;
  /** Default: core's real clock. */
  clock?: WaitClock;
}

/**
 * The key the per-caller bound counts under: an agent's token when the principal carries its
 * id (every bearer request does), else the agent; a person's user id.
 */
export function waitCallerKey(principal: Principal): string {
  if (principal.kind === "user") return `user:${principal.userId}`;
  return principal.tokenId !== undefined ? `token:${principal.tokenId}` : `agent:${principal.agentId}`;
}

export const tooManyWaits = () =>
  new HttpError(
    503,
    "too_many_waits",
    `too many waits are in progress on this server; retry in ${WAIT_RETRY_AFTER_SECONDS} seconds`,
    { "Retry-After": String(WAIT_RETRY_AFTER_SECONDS) },
  );

export const tooManyWaitsForCaller = (inProgress: number) =>
  new HttpError(
    429,
    "too_many_waits_for_caller",
    `this caller already has ${inProgress} ${inProgress === 1 ? "wait" : "waits"} in progress on this server, the most it may have at once; ` +
      "let one finish (or stop it) before starting another",
    { "Retry-After": String(WAIT_RETRY_AFTER_SECONDS) },
  );

export class WaitService {
  readonly maxConcurrent: number;
  readonly maxPerCaller: number;
  readonly pollIntervalMs: number;
  readonly clock: WaitClock | undefined;
  #active = 0;
  readonly #perCaller = new Map<string, number>();
  readonly #drain = new AbortController();

  constructor(opts: WaitServiceOptions = {}) {
    this.maxConcurrent = opts.maxConcurrent ?? MAX_CONCURRENT_WAITS;
    this.maxPerCaller = opts.maxPerCaller ?? MAX_CONCURRENT_WAITS_PER_CALLER;
    this.pollIntervalMs = opts.pollIntervalMs ?? WAIT_POLL_INTERVAL_MS;
    this.clock = opts.clock;
    if (!Number.isInteger(this.maxConcurrent) || this.maxConcurrent < 1) {
      throw new RangeError("maxConcurrent must be a positive integer");
    }
    if (!Number.isInteger(this.maxPerCaller) || this.maxPerCaller < 1) {
      throw new RangeError("maxPerCaller must be a positive integer");
    }
  }

  /** Waits in flight now. */
  get active(): number {
    return this.#active;
  }

  /** Waits in flight now for one caller key (see `waitCallerKey`). */
  activeFor(caller: string): number {
    return this.#perCaller.get(caller) ?? 0;
  }

  /** Callers with at least one wait in flight (the size of the per-caller map). */
  get callers(): number {
    return this.#perCaller.size;
  }

  get draining(): boolean {
    return this.#drain.signal.aborted;
  }

  /**
   * Runs one wait for `caller` (a `waitCallerKey`). `fn` gets a signal that aborts on drain or
   * when `signal` (the request's) aborts. Refused with 429 `too_many_waits_for_caller` when
   * the caller already has `maxPerCaller` waits running, else with 503 `too_many_waits` when
   * `maxConcurrent` waits are running in all.
   */
  async run<T>(
    caller: string,
    signal: AbortSignal | undefined,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const mine = this.#perCaller.get(caller) ?? 0;
    if (mine >= this.maxPerCaller) throw tooManyWaitsForCaller(mine);
    if (this.#active >= this.maxConcurrent) throw tooManyWaits();
    this.#active++;
    this.#perCaller.set(caller, mine + 1);
    try {
      return await fn(signal ? AbortSignal.any([signal, this.#drain.signal]) : this.#drain.signal);
    } finally {
      this.#active--;
      const left = (this.#perCaller.get(caller) ?? 1) - 1;
      if (left > 0) this.#perCaller.set(caller, left);
      else this.#perCaller.delete(caller);
    }
  }

  /** Ends every in-flight wait (answered as a timeout). Idempotent. */
  drain(): void {
    this.#drain.abort();
  }
}
