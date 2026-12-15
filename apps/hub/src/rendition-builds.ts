// Rendition builds this process has started and not yet finished. A `get` answers `pending`
// after its wait bound and leaves its build running; at shutdown the hub must neither exit under
// such a build (a DWS call may already hold the document) nor wait for it longer than its drain
// allows. `drain` waits up to a grace time, then cancels what is left through each build's
// signal; the store records a cancelled build as a failed attempt (services/renditions.ts), so
// nothing is left as a silent lease. After `drain` starts, new builds start cancelled: nothing
// is sent.

/**
 * At shutdown: how long builds in flight may finish by themselves, then how long cancelled ones
 * have to record their failed attempt. Together under Fly's default kill timeout (5 s; fly.toml
 * sets none), with room for the rest of the drain.
 */
export const RENDITION_DRAIN_GRACE_MS = 2_500;
export const RENDITION_DRAIN_SETTLE_MS = 1_500;
/**
 * Maximum concurrent fire-and-forget background rendition pre-warms per hub process.
 * Bounds peak memory (each build buffers the source artifact before sending to DWS) so a burst
 * of publishes never starves foreground requests on a 1 GB Fly machine.
 */
export const MAX_CONCURRENT_BACKGROUND_RENDITIONS = 2;

export class RenditionBuilds {
  readonly #builds = new Map<Promise<unknown>, AbortController>();
  #backgroundInFlight = 0;
  #stopping = false;

  get inFlight(): number {
    return this.#builds.size;
  }

  get backgroundInFlight(): number {
    return this.#backgroundInFlight;
  }

  /** Runs one build with a signal that `drain` aborts. */
  run<T>(build: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    if (this.#stopping) controller.abort(new Error("the hub is stopping"));
    const p = build(controller.signal);
    const tracked = p.then(
      () => {},
      () => {},
    );
    this.#builds.set(tracked, controller);
    void tracked.then(() => this.#builds.delete(tracked));
    return p;
  }

  /**
   * Runs one best-effort background pre-warm build if the hub is not stopping and fewer than
   * `maxConcurrent` background builds are currently running; returns null when skipped.
   */
  runBackground(
    build: (signal: AbortSignal) => Promise<void>,
    maxConcurrent = MAX_CONCURRENT_BACKGROUND_RENDITIONS,
  ): Promise<void> | null {
    if (this.#stopping || this.#backgroundInFlight >= maxConcurrent) return null;
    this.#backgroundInFlight += 1;
    return this.run(async (signal) => {
      try {
        await build(signal);
      } finally {
        this.#backgroundInFlight -= 1;
      }
    });
  }

  /**
   * Waits up to `graceMs` for the builds in flight, then aborts the rest and waits up to
   * `settleMs` more for them to record their failed attempt. Resolves with how many finished
   * by themselves and how many were cancelled.
   */
  async drain(graceMs: number, settleMs = 2_000): Promise<{ finished: number; cancelled: number }> {
    this.#stopping = true;
    const all = [...this.#builds.keys()];
    if (all.length === 0) return { finished: 0, cancelled: 0 };
    await within(Promise.all(all), graceMs);
    const left = [...this.#builds.entries()];
    for (const [, controller] of left) controller.abort(new Error("the hub is stopping"));
    await within(Promise.all(left.map(([p]) => p)), settleMs);
    return { finished: all.length - left.length, cancelled: left.length };
  }
}

async function within(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([p, new Promise<void>((r) => (timer = setTimeout(r, ms)))]);
  clearTimeout(timer);
}
