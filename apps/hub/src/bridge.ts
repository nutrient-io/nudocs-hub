// The bridge endpoint's process-wide side (Milestone 6, step 5; docs/ARCHITECTURE.md "The bridge
// endpoint ", "The bounds", "The deadline", "Errors a page can see "): the counts
// in flight (BridgeAdmission), the two rates for a render, the memory of verified render rows,
// the bounded set behind the denied `bridge.call` rows, the bridge's clock, and the mapping of a
// refusal a page can see to its body (toBridgeResponse). The checks themselves, in their order,
// are ops.bridgeCall's.
//
// All of it is in memory in each process, so two machines allow twice as many: the bounds bound
// load and audit rows and are not a security control. A refusal here is load shedding: no log
// line, no audit row.

import {
  type AnyBridgeMethod,
  type ArtifactFileLimits,
  BridgeDeadlineError,
  BridgeError,
  type BridgeModule,
  InvalidError,
  type StateLimits,
} from "@artifact-hub/core";
import { BRIDGE_ANSWER_MAX_BYTES, bridgeErrorBody, encodeBridgeAnswer } from "@artifact-hub/sandbox";
import { ZodError } from "zod";
import type { Config } from "./config.js";
import { HttpError } from "./errors.js";
import { PerCallerRate } from "./people.js";

/** Gives a place back. Safe to call twice: only the first call counts. */
export type Release = () => void;

function once(fn: () => void): Release {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    fn();
  };
}

/** Seconds a call refused for a full count is told to wait (`Retry-After`). */
export const BRIDGE_RETRY_AFTER_SECONDS = 1;
/** Render rows remembered per process; when full, the oldest is forgotten (and read again if named). */
export const BRIDGE_REMEMBERED_RENDERS_MAX = 10_000;
/** Renders and codes the denied `bridge.call` row was written for, per process; when full no row is written. */
export const BRIDGE_DENIED_ROWS_MAX = 10_000;
/** Renders the allowed `bridge.viewer_read` row was written for, per process; when full the oldest kept entry is evicted. */
export const BRIDGE_VIEWER_READ_ROWS_MAX = 10_000;

/**
 * Bounded per-process deduplication set for denied `bridge.call` audit rows.
 * Each reserved key starts as `"pending"` while its insert is in flight; `kept()` transitions it
 * to `"kept"`, and `released()` deletes it so a later call can retry. When full, new keys are
 * declined so denied-call floods cannot grow memory unboundedly.
 */
class BoundedDenials {
  readonly #entries = new Map<string, "pending" | "kept">();

  constructor(readonly max: number) {}

  reserve(key: string): DenialReservation | null {
    if (this.#entries.has(key) || this.#entries.size >= this.max) return null;
    this.#entries.set(key, "pending");
    let settled = false;
    return {
      kept: () => {
        if (settled) return;
        settled = true;
        if (this.#entries.get(key) === "pending") this.#entries.set(key, "kept");
      },
      released: () => {
        if (settled) return;
        settled = true;
        this.#entries.delete(key);
      },
    };
  }
}

function awaitWithSignal(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new BridgeDeadlineError());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(new BridgeDeadlineError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Per-render deduplicator for allowed `bridge.viewer_read` audit rows.
 *
 * A render only skips auditing (`audit: false`) once a `bridge.viewer_read` row has been confirmed
 * committed (`kept()`). Concurrent `viewer.get` calls arriving while an earlier audited call for
 * the same render is still in flight await that in-flight attempt (bounded by their own abort
 * signal) and re-check once it settles: if the first call commits (`kept()`), waiters proceed
 * without writing a duplicate row; if the first call fails gate, aborts, or rolls back
 * (`released()`), the next waiter acquires the audit reservation and persists the row.
 *
 * In-flight entries live in `#pending` separate from `#kept` (which is bounded to `maxKept` with
 * FIFO eviction on `kept()`), so high pending concurrency or full kept capacity can never drop
 * auditing.
 */
class ViewerReadDeduplicator {
  readonly #kept = new Set<string>();
  readonly #pending = new Map<string, Promise<void>>();

  constructor(readonly maxKept: number) {}

  async reserve(renderId: string, signal?: AbortSignal): Promise<ViewerReadReservation> {
    while (true) {
      if (signal?.aborted) throw new BridgeDeadlineError();
      if (this.#kept.has(renderId)) return NO_VIEWER_READ_AUDIT;
      const inflight = this.#pending.get(renderId);
      if (inflight) {
        await awaitWithSignal(inflight, signal);
        continue;
      }
      let resolve!: () => void;
      const done = new Promise<void>((r) => {
        resolve = r;
      });
      this.#pending.set(renderId, done);
      let settled = false;
      return {
        audit: true,
        kept: () => {
          if (settled) return;
          settled = true;
          this.#pending.delete(renderId);
          if (this.maxKept > 0 && !this.#kept.has(renderId)) {
            if (this.#kept.size >= this.maxKept) {
              const oldest = this.#kept.values().next();
              if (!oldest.done) this.#kept.delete(oldest.value);
            }
            this.#kept.add(renderId);
          }
          resolve();
        },
        released: () => {
          if (settled) return;
          settled = true;
          this.#pending.delete(renderId);
          resolve();
        },
      };
    }
  }
}

const NO_VIEWER_READ_AUDIT: ViewerReadReservation = Object.freeze({
  audit: false,
  kept() {},
  released() {},
});

/**
 * The limits handed to a method's parse and run: the three ARTIFACT_STATE_* variables of the
 * configuration, and `maxAnswerBytes`, the protocol's BRIDGE_ANSWER_MAX_BYTES (core does not
 * import the sandbox package).
 */
export function stateLimits(config: Config): StateLimits {
  return Object.freeze({ ...config.state, maxAnswerBytes: BRIDGE_ANSWER_MAX_BYTES });
}

/** The limits of `files`, from configuration. */
export function fileLimits(config: Config): ArtifactFileLimits {
  return Object.freeze({ ...config.files });
}

/** 503 `busy` (the general body): a full count in flight, for the process or for the item. */
export const bridgeBusy = () =>
  new HttpError(503, "busy", "too many bridge calls are in progress; retry in a second", {
    "Retry-After": String(BRIDGE_RETRY_AFTER_SECONDS),
  });
/** 403 `render_required` (the general body): the call names no render of this person's for this version. */
export const renderRequired = () =>
  new HttpError(403, "render_required", "the call names no render of this item and version for you");
/** 503 `deadline_exceeded` (the general body): the call was not answered by its deadline. */
export const deadlineExceeded = () =>
  new HttpError(503, "deadline_exceeded", "the bridge call was not answered in time");

/**
 * Calls in flight, for the process and for each item, counted as waits.ts counts its own: a
 * place is taken before the work and given back once, when the work has stopped. Each `enter`
 * throws 503 `busy` when its count is full.
 */
export class BridgeAdmission {
  #process = 0;
  readonly #items = new Map<string, number>();

  constructor(
    readonly maxInFlight: number,
    readonly maxPerItem: number,
  ) {
    if (!Number.isInteger(maxInFlight) || maxInFlight < 1)
      throw new RangeError("maxInFlight must be a positive integer");
    if (!Number.isInteger(maxPerItem) || maxPerItem < 1)
      throw new RangeError("maxPerItem must be a positive integer");
  }

  /** Calls holding a place in the process now. */
  get inFlight(): number {
    return this.#process;
  }

  /** Calls holding a place for `itemId` now. */
  inFlightFor(itemId: string): number {
    return this.#items.get(itemId) ?? 0;
  }

  /** Items with a call in flight (the size of the per-item map). */
  get items(): number {
    return this.#items.size;
  }

  enterProcess(): Release {
    if (this.#process >= this.maxInFlight) throw bridgeBusy();
    this.#process++;
    return once(() => {
      this.#process--;
    });
  }

  enterItem(itemId: string): Release {
    const n = this.#items.get(itemId) ?? 0;
    if (n >= this.maxPerItem) throw bridgeBusy();
    this.#items.set(itemId, n + 1);
    return once(() => {
      const left = (this.#items.get(itemId) ?? 1) - 1;
      if (left > 0) this.#items.set(itemId, left);
      else this.#items.delete(itemId);
    });
  }
}

/** A verified render row as remembered: its declared set and its time (ms on the database's clock). */
export interface RememberedRender {
  declared: string[];
  at: number;
}

export interface BridgeServiceOptions {
  /**
   * The bridge's clock (ms): the two rates and the age of a render are read from it. Default
   * Date.now. A test option, as the people picker's clock is. The deadline is real time.
   */
  now?: () => number;
}

/** Rolling window length for per-artifact AI token budgets (24 hours). */
export const AI_TOKEN_WINDOW_MS = 24 * 60 * 60 * 1000;
const AI_TOKEN_METER_MAX_ITEMS = 10_000;

/**
 * Per-artifact rolling-window token meter. Keyed by `itemId`
 * so multiple viewers or renders of the same artifact share one 24-hour budget. Throws
 * `BridgeError("limit_reached", "ai_budget")` once `used >= dailyBudget`.
 */
export class AiTokenMeter {
  readonly #entries = new Map<string, Array<{ at: number; tokens: number }>>();

  constructor(
    readonly dailyBudget: number,
    readonly windowMs: number = AI_TOKEN_WINDOW_MS,
    private readonly now: () => number = Date.now,
  ) {
    if (!Number.isSafeInteger(dailyBudget) || dailyBudget < 1) {
      throw new RangeError("dailyBudget must be a positive integer");
    }
    if (!Number.isSafeInteger(windowMs) || windowMs < 1) {
      throw new RangeError("windowMs must be a positive integer");
    }
  }

  #prune(itemId: string, now: number): Array<{ at: number; tokens: number }> | undefined {
    const list = this.#entries.get(itemId);
    if (!list) return undefined;
    let firstValid = 0;
    while (firstValid < list.length && now - (list[firstValid]?.at ?? 0) >= this.windowMs) {
      firstValid++;
    }
    if (firstValid > 0) list.splice(0, firstValid);
    if (list.length === 0) {
      this.#entries.delete(itemId);
      return undefined;
    }
    return list;
  }

  /** Tokens used by `itemId` within the rolling window ending now. */
  used(itemId: string): number {
    const list = this.#prune(itemId, this.now());
    if (!list) return 0;
    let total = 0;
    for (const e of list) total += e.tokens;
    return total;
  }

  /** Refuses with `409 limit_reached (ai_budget)` when `itemId` has reached its rolling budget. */
  assertWithinBudget(itemId: string): void {
    if (this.used(itemId) >= this.dailyBudget) {
      throw new BridgeError("limit_reached", "ai_budget");
    }
  }

  /** Records `tokens` spent for `itemId` at `now()` and returns the updated rolling total. */
  record(itemId: string, tokens: number): number {
    const now = this.now();
    if (!Number.isSafeInteger(tokens) || tokens <= 0) return this.used(itemId);
    let list = this.#prune(itemId, now);
    if (!list) {
      if (this.#entries.size >= AI_TOKEN_METER_MAX_ITEMS) {
        for (const k of this.#entries.keys()) {
          this.#prune(k, now);
        }
        if (this.#entries.size >= AI_TOKEN_METER_MAX_ITEMS) {
          const oldest = this.#entries.keys().next();
          if (!oldest.done) this.#entries.delete(oldest.value);
        }
      }
      list = [];
      this.#entries.set(itemId, list);
    }
    const last = list[list.length - 1];
    if (last && last.at === now) {
      last.tokens += tokens;
    } else {
      list.push({ at: now, tokens });
    }
    let total = 0;
    for (const e of list) total += e.tokens;
    return total;
  }
}

/** The process's bridge state, built once per app (createApp) from the configuration. */
export class BridgeService {
  readonly admission: BridgeAdmission;
  /** File-transfer concurrency cap (process-wide and per-item) for `files.add` and `files.get`. */
  readonly fileAdmission: BridgeAdmission;
  /** Calls of one render, keyed by the render id. */
  readonly rate: PerCallerRate;
  /** Calls of one render to methods that write. */
  readonly writeRate: PerCallerRate;
  /** AI concurrency bounds: process-wide and per artifact. */
  readonly aiAdmission: BridgeAdmission;
  /** AI per-artifact call rate, keyed by itemId. */
  readonly aiRate: PerCallerRate;
  /** AI per-artifact 24-hour rolling token budget, keyed by itemId. */
  readonly aiTokens: AiTokenMeter;
  /** External connector calls in flight, for the process and for each item. */
  readonly connectorAdmission: BridgeAdmission;
  /** External connector calls per artifact, keyed by itemId. */
  readonly connectorRate: PerCallerRate;
  readonly now: () => number;
  readonly renderMaxAgeMs: number;
  readonly deadlineMs: number;
  /** The limits handed to the methods (stateLimits). */
  readonly limits: StateLimits;
  /** The limits of `files` (fileLimits). */
  readonly fileLimits: ArtifactFileLimits;
  readonly #renders = new Map<string, RememberedRender>();
  readonly #denied = new BoundedDenials(BRIDGE_DENIED_ROWS_MAX);
  readonly #viewerReads = new ViewerReadDeduplicator(BRIDGE_VIEWER_READ_ROWS_MAX);

  constructor(config: Config, opts: BridgeServiceOptions = {}) {
    const b = config.bridge;
    const a = config.ai;
    const c = config.connector;
    this.now = opts.now ?? Date.now;
    this.admission = new BridgeAdmission(b.maxInFlight, b.maxInFlightPerItem);
    this.fileAdmission = new BridgeAdmission(
      b.maxFileInFlight,
      Math.min(b.maxInFlightPerItem, b.maxFileInFlight),
    );
    this.rate = new PerCallerRate(b.rateMaxCalls, b.rateWindowSeconds * 1000, this.now);
    this.writeRate = new PerCallerRate(b.writeRateMaxCalls, b.writeRateWindowSeconds * 1000, this.now);
    this.aiAdmission = new BridgeAdmission(a.maxInFlight, a.maxInFlightPerItem);
    this.aiRate = new PerCallerRate(a.rateMaxCalls, a.rateWindowSeconds * 1000, this.now);
    this.aiTokens = new AiTokenMeter(a.dailyTokenBudgetPerItem, AI_TOKEN_WINDOW_MS, this.now);
    this.connectorAdmission = new BridgeAdmission(c.maxInFlight, c.maxInFlightPerItem);
    this.connectorRate = new PerCallerRate(c.rateMaxCalls, c.rateWindowSeconds * 1000, this.now);
    this.renderMaxAgeMs = b.renderMaxAgeSeconds * 1000;
    this.deadlineMs = b.callDeadlineSeconds * 1000;
    this.limits = stateLimits(config);
    this.fileLimits = fileLimits(config);
  }

  /**
   * The key a verified render row is remembered under: organisation, person, item, version and
   * id together, so a remembered row is never served for another person or another version.
   */
  static renderKey(
    orgId: string,
    userId: string,
    itemId: string,
    versionId: string,
    renderId: string,
  ): string {
    return [orgId, userId, itemId, versionId, renderId].join("\n");
  }

  remembered(key: string): RememberedRender | undefined {
    return this.#renders.get(key);
  }

  remember(key: string, render: RememberedRender): void {
    if (this.#renders.size >= BRIDGE_REMEMBERED_RENDERS_MAX && !this.#renders.has(key)) {
      const oldest = this.#renders.keys().next();
      if (!oldest.done) this.#renders.delete(oldest.value);
    }
    this.#renders.set(key, render);
  }

  /** Whether a render was made longer ago than BRIDGE_RENDER_MAX_AGE_SECONDS, by the bridge's clock now. */
  tooOld(render: RememberedRender): boolean {
    return this.now() - render.at > this.renderMaxAgeMs;
  }

  /**
   * The first time a render meets a code in this process, while the set has room, the pair is
   * reserved and a Reservation is returned: the denied `bridge.call` row is written then. A call
   * that meets the pair while the reservation is held (the row's insert in flight) or after it
   * was kept gets null and writes nothing. `kept()` after the insert succeeded keeps the pair for
   * good; `released()` after it failed frees it, so a later call writes the row.
   */
  reserveDenial(renderId: string, code: string): DenialReservation | null {
    return this.#denied.reserve(`${renderId}\n${code}`);
  }

  /**
   * Acquires the per-render audit reservation for an allowed `viewer.get` call. The first call for
   * a render receives `audit: true` and holds the pending slot until `kept()` (after commit) or
   * `released()` (on failure/rollback). Concurrent calls for the same render await the pending
   * attempt (respecting `signal`) and only receive `audit: false` once a row is confirmed kept;
   * if the pending attempt releases without committing, the next waiter audits instead. When
   * `BRIDGE_VIEWER_READ_ROWS_MAX` kept entries are reached, the oldest kept entry is evicted on
   * `kept()` so new renders continue to be audited.
   */
  reserveViewerRead(renderId: string, signal?: AbortSignal): Promise<ViewerReadReservation> {
    return this.#viewerReads.reserve(renderId, signal);
  }
}

/** A reserved render and code whose denied row is being written (BridgeService.reserveDenial). */
export interface DenialReservation {
  kept(): void;
  released(): void;
}

/** A per-render audit reservation for an allowed `viewer.get` (BridgeService.reserveViewerRead). */
export interface ViewerReadReservation {
  readonly audit: boolean;
  kept(): void;
  released(): void;
}

/** One registered method and the capability of its module. */
export interface RegisteredMethod {
  capability: string;
  method: AnyBridgeMethod;
}

/** The methods of the build's modules by name (servedCapabilities has refused names given twice). */
export function bridgeMethods(modules: readonly BridgeModule[]): ReadonlyMap<string, RegisteredMethod> {
  const out = new Map<string, RegisteredMethod>();
  for (const m of modules)
    for (const method of m.methods) out.set(method.name, { capability: m.capability, method });
  return out;
}

/** What the route sends: the status, the exact text of the body, the headers. */
export interface BridgeHttpResponse {
  status: number;
  body: string;
  headers: Record<string, string>;
}

/** The headers of every bridge answer. */
export const BRIDGE_ANSWER_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
});

/** A success: 200 and the body the method's transaction encoded before it committed. */
export function bridgeSuccess(body: string): BridgeHttpResponse {
  return { status: 200, body, headers: { ...BRIDGE_ANSWER_HEADERS } };
}

/**
 * A refusal a page can see, as its bridge answer, or null for anything else (which keeps the
 * hub's general body). A BridgeError answers its own code, status and extra value; a ZodError, a
 * core InvalidError and the body reader's 400 and 415 answer `invalid_params`, its 413
 * `too_large`. The body is written by bridgeErrorBody from the code and the extra value alone, so
 * the text of a thrown error never reaches the wire.
 */
export function toBridgeResponse(err: unknown): BridgeHttpResponse | null {
  let code: BridgeError["code"];
  let status: number;
  let extra: string | number | undefined;
  if (err instanceof BridgeError) {
    code = err.code;
    status = err.status;
    extra = err.extra;
  } else if (err instanceof ZodError || err instanceof InvalidError) {
    code = "invalid_params";
    status = 400;
  } else if (err instanceof HttpError && (err.status === 400 || err.status === 415)) {
    code = "invalid_params";
    status = 400;
  } else if (err instanceof HttpError && err.status === 413) {
    code = "too_large";
    status = 413;
  } else {
    return null;
  }
  const body = encodeBridgeAnswer({ ok: false, error: bridgeErrorBody(code, extra) });
  return { status, body, headers: { ...BRIDGE_ANSWER_HEADERS } };
}
