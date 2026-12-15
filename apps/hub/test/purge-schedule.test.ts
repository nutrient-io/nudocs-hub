// The scheduled purge loop on its own (no database): fake timers, an injected `run`.
// The database-backed and real-process cases are in purge-schedule-db.test.ts.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { DeletedItemCommentPurgeResult, PurgeResult } from "@artifact-hub/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatPurgeRun,
  MAX_PURGE_ERROR_LENGTH,
  PURGE_DISABLED_LINE,
  type PurgeScheduleOptions,
  REKEY_SWEEP_INTERVAL_MS,
  scheduledPurgeRun,
  startPurgeSchedule,
  startRekeySweep,
} from "../src/purge-schedule.js";

const ZERO: PurgeResult = {
  attempted: 0,
  completed: 0,
  bytesDeleted: 0,
  stillReferenced: 0,
  failed: 0,
  deferred: 0,
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A schedule whose runs, log lines and errors are recorded. `run` defaults to an instant all-zero run. */
function harness(opts: Partial<PurgeScheduleOptions> & { run?: PurgeScheduleOptions["run"] } = {}) {
  const lines: string[] = [];
  const errors: string[] = [];
  /** Fake-clock time at which each run started, and the signal it was given. */
  const runs: { at: number; signal: AbortSignal }[] = [];
  const run = opts.run ?? (async () => ZERO);
  const schedule = startPurgeSchedule({
    intervalMs: 1000,
    random: () => 0,
    log: (l) => lines.push(l),
    logError: (l) => errors.push(l),
    ...opts,
    run: (signal) => {
      runs.push({ at: Date.now(), signal });
      return run(signal);
    },
  });
  return { schedule, lines, errors, runs };
}

/** Lets settled promises run their callbacks without moving the fake clock. */
const flush = () => vi.advanceTimersByTimeAsync(0);

/**
 * Cleanup: stops the schedule while moving the fake clock, so a run waiting on a fake timer
 * settles (otherwise a failed assertion would turn into a hung test).
 */
async function stopNow(h: { schedule: { stop(): Promise<void> } }): Promise<void> {
  let done = false;
  const stopping = h.schedule.stop().then(() => {
    done = true;
  });
  for (let i = 0; i < 100 && !done; i++) await vi.advanceTimersByTimeAsync(1000);
  await stopping;
}

// Only the timer functions and Date are faked; setImmediate and process events stay real, so
// an unhandled rejection is still reported while a test runs.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("purge schedule", () => {
  it("S1: never starts a second run while one is in flight; the next starts one interval after it settles", async () => {
    const first = deferred<PurgeResult>();
    const h = harness({ run: () => (h.runs.length === 1 ? first.promise : Promise.resolve(ZERO)) });
    try {
      await flush();
      expect(h.runs).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(20 * 1000); // twenty intervals while the first run hangs
      expect(h.runs, "no second run may start while the first is in flight").toHaveLength(1);

      first.resolve(ZERO);
      await flush();
      const settledAt = Date.now();
      await vi.advanceTimersByTimeAsync(999);
      expect(h.runs, "the next run is not due before one interval after the first settled").toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.runs, "exactly one more run, one interval after the first settled").toHaveLength(2);
      expect(h.runs[1]?.at).toBe(settledAt + 1000);
    } finally {
      await stopNow(h);
    }
  });

  describe("S2: a failed run is logged by message and the loop goes on", () => {
    const cases: [string, PurgeScheduleOptions["run"], string][] = [
      [
        "rejects with an Error",
        async () => Promise.reject(new Error("database unreachable")),
        "database unreachable",
      ],
      [
        "throws synchronously",
        () => {
          throw new Error("thrown before any promise");
        },
        "thrown before any promise",
      ],
      ["rejects with a non-Error", () => Promise.reject("plain string reason"), "plain string reason"],
      ["rejects with undefined", () => Promise.reject(undefined), "undefined"],
    ];
    it.each(cases)("%s", async (_label, failing, message) => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      const h = harness({ run: (signal) => (h.runs.length === 1 ? failing(signal) : Promise.resolve(ZERO)) });
      try {
        await flush();
        expect(h.runs).toHaveLength(1);
        expect(h.errors, "the failure is logged through logError, message only").toEqual([
          `hub: purge run failed: ${message}`,
        ]);
        await vi.advanceTimersByTimeAsync(1000);
        expect(h.runs, "the next run still happens one interval later").toHaveLength(2);
        await new Promise((resolve) => setImmediate(resolve)); // let Node report unhandled rejections
        expect(unhandled, "a failed run must not cause an unhandled rejection").toEqual([]);
        expect(h.lines.filter((l) => l.startsWith("hub: purge run:"))).toHaveLength(1); // the second run
      } finally {
        process.off("unhandledRejection", onUnhandled);
        await stopNow(h);
      }
    });

    it("the logged message is one line, without the stack, capped at 500 characters", async () => {
      const long = new Error(`first line\n  second line ${"x".repeat(2000)}`);
      const h = harness({ run: () => Promise.reject(long) });
      try {
        await flush();
        const [line] = h.errors;
        expect(h.errors).toHaveLength(1);
        expect(line).toBe(
          `hub: purge run failed: ${`first line second line ${"x".repeat(2000)}`.slice(0, MAX_PURGE_ERROR_LENGTH)}`,
        );
        expect(line).not.toContain("\n");
        expect(line).not.toContain("purge-schedule.test.ts"); // no stack frame
      } finally {
        await h.schedule.stop();
      }
    });
  });

  describe("S3: stop", () => {
    it("before the first run: run is never called, however far the timers advance", async () => {
      const h = harness({ random: () => 0.5 });
      await h.schedule.stop();
      await vi.advanceTimersByTimeAsync(60 * 1000);
      expect(h.runs, "no run after stop()").toHaveLength(0);
    });

    it("during a run: aborts that run's signal, resolves only after it settles, and no run starts afterwards", async () => {
      const inFlight = deferred<PurgeResult>();
      const h = harness({ run: () => inFlight.promise });
      await flush();
      expect(h.runs).toHaveLength(1);
      const signal = h.runs[0]?.signal as AbortSignal;
      expect(signal.aborted).toBe(false);

      let stopped = false;
      const stopping = h.schedule.stop().then(() => {
        stopped = true;
      });
      expect(signal.aborted, "stop() aborts the signal the in-flight run received").toBe(true);
      await vi.advanceTimersByTimeAsync(5000);
      expect(stopped, "stop() must not resolve while the run is still in flight").toBe(false);

      inFlight.resolve(ZERO);
      await stopping;
      expect(stopped).toBe(true);
      await vi.advanceTimersByTimeAsync(60 * 1000);
      expect(h.runs, "no run starts after stop(), even when stop() came during a run").toHaveLength(1);
      expect(vi.getTimerCount(), "no timer is left armed").toBe(0);
    });

    it("is idempotent: twice at once, and again afterwards", async () => {
      const inFlight = deferred<PurgeResult>();
      const h = harness({ run: () => inFlight.promise });
      await flush();
      const a = h.schedule.stop();
      const b = h.schedule.stop();
      inFlight.resolve(ZERO);
      await expect(Promise.all([a, b])).resolves.toEqual([undefined, undefined]);
      await expect(h.schedule.stop()).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(60 * 1000);
      expect(h.runs).toHaveLength(1);
    });
  });

  it("S4: intervalMs 0 never calls run, arms no timer, and logs the disabled line", async () => {
    const h = harness({ intervalMs: 0 });
    expect(h.lines, "exactly the disabled line").toEqual([PURGE_DISABLED_LINE]);
    expect(PURGE_DISABLED_LINE).toBe("hub: scheduled blob purge disabled (PURGE_INTERVAL_SECONDS=0)");
    expect(vi.getTimerCount(), "nothing is scheduled").toBe(0);
    await vi.advanceTimersToNextTimerAsync();
    expect(h.runs, "run is never called when disabled").toHaveLength(0);
    await expect(h.schedule.stop()).resolves.toBeUndefined();
  });

  it("S5: the first run waits random() * interval (250 ms of 1000), the second one interval after the first settled", async () => {
    const h = harness({
      random: () => 0.25,
      // Each run takes 100 ms, so "one interval after it settles" differs from a fixed rate.
      run: () => new Promise((resolve) => setTimeout(() => resolve(ZERO), 100)),
    });
    try {
      expect(h.lines[0]).toBe("hub: blob purge every 1 s, first run in 0.3 s");
      await vi.advanceTimersByTimeAsync(249);
      expect(h.runs, "not before random() * interval").toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(
        h.runs.map((r) => r.at),
        "the first run at 250 ms",
      ).toEqual([250]);
      await vi.advanceTimersByTimeAsync(100 + 999); // settled at 350; 1349 now
      expect(h.runs).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(
        h.runs.map((r) => r.at),
        "the second run one interval after the first settled",
      ).toEqual([250, 1350]);
    } finally {
      await stopNow(h);
    }
  });

  it("S6: logs exactly one line per run, from the run's PurgeResult and duration, all-zero runs included", async () => {
    const known: PurgeResult = {
      attempted: 7,
      completed: 4,
      bytesDeleted: 3,
      stillReferenced: 1,
      failed: 2,
      deferred: 1,
    };
    let n = 0;
    const h = harness({
      intervalMs: 600_000,
      random: () => 0.5,
      run: () => {
        n++;
        return new Promise((resolve) => setTimeout(() => resolve(n === 1 ? known : ZERO), n === 1 ? 42 : 5));
      },
    });
    try {
      await vi.advanceTimersByTimeAsync(300_000 + 42);
      await vi.advanceTimersByTimeAsync(600_000 + 5);
      expect(h.lines).toEqual([
        "hub: blob purge every 600 s, first run in 300 s",
        "hub: purge run: attempted=7 completed=4 bytesDeleted=3 stillReferenced=1 failed=2 deferred=1 (42 ms)",
        "hub: purge run: attempted=0 completed=0 bytesDeleted=0 stillReferenced=0 failed=0 deferred=0 (5 ms)",
      ]);
      expect(h.errors).toEqual([]);
    } finally {
      await stopNow(h);
    }
  });

  describe("S8: each run sweeps the comments of deleted items first, and neither part stops the other", () => {
    const SWEPT: DeletedItemCommentPurgeResult = { items: 1, threadsDeleted: 2, commentsDeleted: 4 };
    const live = () => new AbortController().signal;

    it("the sweep runs before the blob purge, and its counts follow the blob purge's in the run's line", async () => {
      const order: string[] = [];
      const errors: string[] = [];
      const r = await scheduledPurgeRun(live(), {
        sweepComments: async () => {
          order.push("comments");
          return SWEPT;
        },
        purgeBlobs: async () => {
          order.push("blobs");
          return ZERO;
        },
        logError: (l) => errors.push(l),
      });
      expect(order).toEqual(["comments", "blobs"]);
      expect(errors).toEqual([]);
      expect(formatPurgeRun(r, 12)).toBe(
        "hub: purge run: attempted=0 completed=0 bytesDeleted=0 stillReferenced=0 failed=0 deferred=0 deletedItemThreads=2 deletedItemComments=4 (12 ms)",
      );
    });

    it("a failed sweep is logged on one line and the blob purge still runs; the line then has no sweep counts", async () => {
      const errors: string[] = [];
      let blobs = 0;
      const r = await scheduledPurgeRun(live(), {
        sweepComments: async () => {
          throw new Error("connection reset\n    at somewhere");
        },
        purgeBlobs: async () => {
          blobs++;
          return ZERO;
        },
        logError: (l) => errors.push(l),
      }).catch((err: unknown) => ({ rejected: String(err) }));
      expect(r, "the run does not fail because the sweep did").not.toHaveProperty("rejected");
      expect(blobs, "the blob purge still ran").toBe(1);
      if ("rejected" in r) return;
      expect(errors).toEqual(["hub: deleted-item comment sweep failed: connection reset at somewhere"]);
      expect(formatPurgeRun(r, 3)).toBe(
        "hub: purge run: attempted=0 completed=0 bytesDeleted=0 stillReferenced=0 failed=0 deferred=0 (3 ms)",
      );
    });

    it("a failed blob purge fails the run as before, after the sweep has done its work", async () => {
      let swept = 0;
      await expect(
        scheduledPurgeRun(live(), {
          sweepComments: async () => {
            swept++;
            return SWEPT;
          },
          purgeBlobs: async () => {
            throw new Error("store down");
          },
          logError: () => {},
        }),
      ).rejects.toThrow("store down");
      expect(swept).toBe(1);
    });

    it("an aborted run does not start the sweep; the blob purge (which honours the signal) still reports", async () => {
      const controller = new AbortController();
      controller.abort();
      let swept = 0;
      const r = await scheduledPurgeRun(controller.signal, {
        sweepComments: async () => {
          swept++;
          return SWEPT;
        },
        purgeBlobs: async (signal) => {
          expect(signal.aborted).toBe(true);
          return ZERO;
        },
        logError: () => {},
      });
      expect(swept).toBe(0);
      expect(r).toEqual(ZERO);
    });

    it("the page-data sweep runs after the comment sweep and before the blob purge; its failure is logged and stops nothing", async () => {
      const order: string[] = [];
      const errors: string[] = [];
      const steps = (fail: boolean) => ({
        sweepComments: async () => {
          order.push("comments");
          return SWEPT;
        },
        sweepPageData: async () => {
          order.push("page data");
          if (fail) throw new Error("page data down\n  at x");
          return {
            items: 1,
            capabilityGrantsDeleted: 3,
            stateKeysDeleted: 5,
            stateRevisionsDeleted: 1,
            filesDeleted: 0,
            fileRevisionsDeleted: 0,
            blobsPurged: 0,
          };
        },
        purgeBlobs: async () => {
          order.push("blobs");
          return ZERO;
        },
        logError: (l: string) => errors.push(l),
      });
      const r = await scheduledPurgeRun(live(), steps(false));
      expect(order).toEqual(["comments", "page data", "blobs"]);
      expect(formatPurgeRun(r, 5)).toBe(
        "hub: purge run: attempted=0 completed=0 bytesDeleted=0 stillReferenced=0 failed=0 deferred=0 deletedItemThreads=2 deletedItemComments=4 deletedItemCapabilityGrants=3 deletedItemStateKeys=5 deletedItemStateRevisions=1 (5 ms)",
      );
      order.length = 0;
      const failed = await scheduledPurgeRun(live(), steps(true));
      expect(order).toEqual(["comments", "page data", "blobs"]);
      expect(errors).toEqual(["hub: deleted-item page-data sweep failed: page data down at x"]);
      expect(formatPurgeRun(failed, 5)).toBe(
        "hub: purge run: attempted=0 completed=0 bytesDeleted=0 stillReferenced=0 failed=0 deferred=0 deletedItemThreads=2 deletedItemComments=4 (5 ms)",
      );
    });

    it("the sweep gets the run's signal", async () => {
      const controller = new AbortController();
      const seen: AbortSignal[] = [];
      await scheduledPurgeRun(controller.signal, {
        sweepComments: async (signal) => {
          seen.push(signal);
          return SWEPT;
        },
        purgeBlobs: async () => ZERO,
        logError: () => {},
      });
      expect(seen).toEqual([controller.signal]);
    });
  });

  it("rejects an interval setTimeout cannot represent instead of running in a busy loop", () => {
    for (const intervalMs of [-1, 1.5, Number.NaN, 2 ** 31]) {
      expect(() => startPurgeSchedule({ intervalMs, run: async () => ZERO }), String(intervalMs)).toThrow(
        RangeError,
      );
    }
  });
});

describe("working-copy re-key sweep (review of #25)", () => {
  it("runs every minute, logs a run's line only when it returns one, and logs a failure without stopping", async () => {
    const lines: string[] = [];
    const errors: string[] = [];
    const runs: number[] = [];
    const answers: (string | null | Error)[] = [
      null,
      "hub: pdf working copy re-key sweep: rekeyed=1",
      new Error("db\ngone"),
    ];
    const sweep = startRekeySweep({
      random: () => 0.5,
      log: (l) => lines.push(l),
      logError: (l) => errors.push(l),
      run: async () => {
        runs.push(Date.now());
        const a = answers.shift() ?? null;
        if (a instanceof Error) throw a;
        return a;
      },
    });
    try {
      expect(REKEY_SWEEP_INTERVAL_MS).toBe(60_000);
      expect(lines).toEqual(["hub: pdf working copy re-key sweep every 60 s, first run in 30 s"]);
      await vi.advanceTimersByTimeAsync(30_000 + 3 * 60_000);
      expect(runs).toEqual([30_000, 90_000, 150_000, 210_000]);
      expect(lines.slice(1)).toEqual(["hub: pdf working copy re-key sweep: rekeyed=1"]);
      expect(errors).toEqual(["hub: pdf working copy re-key sweep failed: db gone"]);
    } finally {
      await stopNow({ schedule: sweep });
    }
  });

  it("counts the minute from each run's start: a slow run adds no idle minute, and one longer than a minute is followed at once", async () => {
    const runs: number[] = [];
    const durations = [45_000, 121_000];
    const sweep = startRekeySweep({
      random: () => 0.5,
      log: () => {},
      run: async () => {
        runs.push(Date.now());
        const d = durations.shift() ?? 0;
        if (d > 0) await new Promise((r) => setTimeout(r, d));
        return null;
      },
    });
    try {
      await vi.advanceTimersByTimeAsync(30_000 + 60_000 + 121_000 + 60_000 + 1_000);
      // 15 s after a 45 s run; 1 ms (setTimeout's least) after a 121 s run; then a minute.
      expect(runs).toEqual([30_000, 90_000, 211_001, 271_001]);
    } finally {
      await stopNow({ schedule: sweep });
    }
  });

  it("stop() aborts the in-flight run's signal and resolves once it settled; nothing runs after", async () => {
    const release = deferred<null>();
    let seen: AbortSignal | undefined;
    let calls = 0;
    const sweep = startRekeySweep({
      intervalMs: 1000,
      random: () => 0,
      log: () => {},
      run: (signal) => {
        calls++;
        seen = signal;
        return release.promise;
      },
    });
    await flush();
    expect(calls).toBe(1);
    let stopped = false;
    const stopping = sweep.stop().then(() => {
      stopped = true;
    });
    await flush();
    expect(seen?.aborted).toBe(true);
    expect(stopped).toBe(false);
    release.resolve(null);
    await stopping;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(1);
  });

  it("refuses an interval of 0 or one setTimeout cannot represent: it never follows PURGE_INTERVAL_SECONDS=0", () => {
    for (const intervalMs of [0, -1, 1.5, Number.NaN, 2 ** 31]) {
      expect(() => startRekeySweep({ intervalMs, run: async () => null }), String(intervalMs)).toThrow(
        RangeError,
      );
    }
  });
});

describe("purge schedule timers (real process)", () => {
  it("S7: the armed timer is unref()ed, so a process with nothing else to do exits", async () => {
    vi.useRealTimers();
    const hubDir = fileURLToPath(new URL("..", import.meta.url));
    const moduleUrl = new URL("../src/purge-schedule.ts", import.meta.url).href;
    const script = `import { startPurgeSchedule } from ${JSON.stringify(moduleUrl)};
startPurgeSchedule({ intervalMs: 60000, random: () => 0.5, run: async () => { throw new Error("must not run"); } });
console.log("armed");`;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: hubDir,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const pid = child.pid;
    let out = "";
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      out += d.toString();
    });
    try {
      const exit = await new Promise<number | null | "still running">((resolve) => {
        const timer = setTimeout(() => resolve("still running"), 15_000);
        child.once("exit", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      expect(out).toContain("armed"); // the schedule was started (and its first run is 30 s away)
      expect(exit, `the pending purge timer must not keep the process alive:\n${out}`).toBe(0);
    } finally {
      if (child.exitCode === null && child.signalCode === null && pid) process.kill(pid, "SIGKILL");
    }
  });
});
