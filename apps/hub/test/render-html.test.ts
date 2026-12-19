import { setImmediate } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { prepareArtifactHtml, StaticSanitiseError } from "@artifact-hub/sandbox";
import { describe, expect, it, vi } from "vitest";
import { HtmlRenderError, prepareHubHtml, reservePreviewInput } from "../src/render-html.js";

const page = '<p id="intro">Summary 🌱</p><a href="#intro">Jump</a>';
const preview = { mode: "static" } as const;
const scope = {
  orgId: "team",
  itemId: "report",
  versionId: "one",
  dataClass: "working",
  audience: "member",
} as const;

describe("Hub HTML preparation", () => {
  it("distinguishes a document beyond the input ceiling from temporary congestion", async () => {
    await expect(reservePreviewInput(64 * 1024 * 1024 + 1)).rejects.toMatchObject({ reason: "input_limit" });
  });

  it("bounds readers waiting for input bytes and reclaims cancelled or expired slots", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const capacity = 64 * 1024 * 1024;
    const release = await reservePreviewInput(capacity);
    try {
      const abort = new AbortController();
      const first = reservePreviewInput(1, abort.signal);
      const expired = Promise.allSettled(Array.from({ length: 63 }, () => reservePreviewInput(1)));
      await expect(reservePreviewInput(1)).rejects.toMatchObject({ reason: "busy" });
      abort.abort();
      await expect(first).rejects.toMatchObject({ name: "AbortError" });
      const last = reservePreviewInput(1);
      vi.advanceTimersByTime(10_000);
      await expect(last).rejects.toMatchObject({ reason: "queue_timeout" });
      for (const outcome of await expired) {
        expect(outcome).toMatchObject({ status: "rejected", reason: { reason: "queue_timeout" } });
      }
    } finally {
      release();
      vi.useRealTimers();
    }
    const again = await reservePreviewInput(capacity);
    again();
  });

  it("prepares a concurrent guest burst once and does not retain a finished preview", async () => {
    const guest = { ...scope, audience: "guest" } as const;
    const report = `<p>${"x".repeat(1_000_000)}</p>`;
    const terminate = vi.spyOn(Worker.prototype, "terminate");
    try {
      const requests = Array.from({ length: 30 }, () => prepareHubHtml(report, preview, undefined, guest));
      const done = await Promise.allSettled(requests);
      expect(done.filter((r) => r.status === "fulfilled")).toHaveLength(30);
      expect(terminate).toHaveBeenCalledTimes(1);
      const [a, b] = await Promise.all(requests);
      if (!a || !b) throw new Error("Missing rendered previews");
      expect(a.html).toEqual(b.html);
      expect(a.report).not.toBe(b.report);
      await prepareHubHtml(report, preview, undefined, guest);
      expect(terminate).toHaveBeenCalledTimes(2);
    } finally {
      terminate.mockRestore();
    }
  });

  it("only coalesces identical HTML, tenant, item, version, audience, classification and options", async () => {
    const terminate = vi.spyOn(Worker.prototype, "terminate");
    const options = {
      mode: "interactive",
      contentOrigin: "https://view.test",
      capabilities: ["state"],
    } as const;
    try {
      for (const other of [
        { ...scope, orgId: "another" },
        { ...scope, itemId: "other" },
        { ...scope, versionId: "two" },
        { ...scope, audience: "guest" as const },
        { ...scope, dataClass: "confidential" },
      ]) {
        const count = terminate.mock.calls.length;
        await Promise.all([
          prepareHubHtml(page, preview, undefined, scope),
          prepareHubHtml(page, preview, undefined, other),
        ]);
        expect(terminate).toHaveBeenCalledTimes(count + 2);
      }
      for (const [source, settings] of [
        [`${page}!`, options],
        [page, { ...options, mode: "static" }],
        [page, { ...options, capabilities: ["files"] }],
        [page, { ...options, contentOrigin: "https://other.test" }],
        [page, { ...options, commentAnchors: true }],
      ] as const) {
        const [a, b] = await Promise.all([
          prepareHubHtml(page, options, undefined, scope),
          prepareHubHtml(source, settings, undefined, scope),
        ]);
        expect(a).toEqual(prepareArtifactHtml(page, options));
        expect(b).toEqual(prepareArtifactHtml(source, settings));
      }
    } finally {
      terminate.mockRestore();
    }
  });

  it("cancels only the departed reader, including the first one to request the render", async () => {
    const first = new AbortController();
    const second = new AbortController();
    const terminate = vi.spyOn(Worker.prototype, "terminate");
    try {
      const tasks = [
        prepareHubHtml(page, preview, first.signal, scope),
        prepareHubHtml(page, preview, second.signal, scope),
        prepareHubHtml(page, preview, undefined, scope),
      ];
      await setImmediate();
      first.abort();
      second.abort();
      const results = await Promise.allSettled(tasks);
      expect(results.slice(0, 2)).toMatchObject([
        { status: "rejected", reason: { name: "AbortError" } },
        { status: "rejected", reason: { name: "AbortError" } },
      ]);
      expect(results[2]).toMatchObject({ status: "fulfilled", value: preview });
      expect(terminate).toHaveBeenCalledTimes(1);
    } finally {
      terminate.mockRestore();
    }
  });

  it("reserves capacity for another item and serves it before the first item's queued variants", async () => {
    const order: string[] = [];
    const open = (itemId: string, versionId: string) =>
      prepareHubHtml(page, preview, undefined, { ...scope, itemId, versionId }).then(() =>
        order.push(versionId),
      );
    const outcomes = await Promise.allSettled([
      open("report", "first"),
      open("report", "second"),
      open("report", "third"),
      open("report", "excess"),
      open("other", "independent"),
    ]);
    expect(outcomes[3]).toMatchObject({ status: "rejected", reason: { reason: "busy" } });
    expect(order).toEqual(["first", "independent", "second", "third"]);
  });

  it("bounds followers and lets a different item in even when the first one is full", async () => {
    const burst = Array.from({ length: 64 }, () => prepareHubHtml(page, preview, undefined, scope));
    await expect(prepareHubHtml(page, preview, undefined, scope)).rejects.toMatchObject({ reason: "busy" });
    const other = prepareHubHtml("other", preview, undefined, { ...scope, itemId: "other" });
    await expect(
      prepareHubHtml("more", preview, undefined, { ...scope, itemId: "more" }),
    ).rejects.toMatchObject({ reason: "busy" });
    await Promise.all(burst);
    await expect(other).resolves.toMatchObject(preview);
  });

  it("drops an abandoned queued group without running it or consuming future queue capacity", async () => {
    const terminate = vi.spyOn(Worker.prototype, "terminate");
    try {
      const active = prepareHubHtml(page, preview, undefined, scope);
      const controller = new AbortController();
      const queued = Array.from({ length: 3 }, () =>
        prepareHubHtml(page, preview, controller.signal, { ...scope, versionId: "cancelled" }),
      );
      controller.abort();
      for (const outcome of await Promise.allSettled(queued)) {
        expect(outcome).toMatchObject({ status: "rejected", reason: { name: "AbortError" } });
      }
      await active;
      await prepareHubHtml(page, preview, undefined, scope);
      expect(terminate).toHaveBeenCalledTimes(2);
    } finally {
      terminate.mockRestore();
    }
  });

  it("shares queued work and its original deadline, then admits a fresh request after expiry", async () => {
    const controller = new AbortController();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const active = prepareHubHtml(page, preview, controller.signal);
    const first = prepareHubHtml(page, preview, undefined, scope);
    vi.advanceTimersByTime(14_999);
    const follower = prepareHubHtml(page, preview, undefined, scope);
    const settled = Promise.allSettled([active, first, follower]);
    try {
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      controller.abort();
      vi.useRealTimers();
      await settled;
    }
    for (const request of [first, follower]) {
      await expect(request).rejects.toMatchObject({ reason: "queue_timeout" });
    }
    await expect(prepareHubHtml(page, preview, undefined, scope)).resolves.toMatchObject(preview);
  });

  it("does not attach a new reader to an active job abandoned by its final reader", async () => {
    const controller = new AbortController();
    const cancelled = prepareHubHtml(page, preview, controller.signal, scope);
    controller.abort();
    const fresh = prepareHubHtml(page, preview, undefined, scope);
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    await expect(fresh).resolves.toMatchObject(preview);
  });
  it.each(["static", "interactive"] as const)("prepares a dense 4.8 MB table in %s mode", async (mode) => {
    const row = "<tr><td>Engineering</td><td>Internal report data</td></tr>";
    const count = Math.ceil(4_800_000 / row.length);
    const html = `<table>${row.repeat(count)}</table><p>End of report</p>`;
    const result = await prepareHubHtml(html, { mode });
    expect(result.mode).toBe(mode);
    expect(result.html).toContain("End of report");
    expect(result.html.match(/<tr>/g)).toHaveLength(count);
  });

  it("yields to other requests and preserves sandbox output, including bridge and comment scripts", async () => {
    for (const mode of ["static", "interactive"] as const) {
      const options = {
        mode,
        contentOrigin: "https://report.example.test",
        capabilities: ["state"],
        commentAnchors: true,
      };
      const rendered = prepareHubHtml(page, options);
      expect(await Promise.race([setImmediate("yielded"), rendered.then(() => "ready")])).toBe("yielded");
      expect(await rendered).toEqual(prepareArtifactHtml(page, options));
    }
  });

  it("distinguishes a genuine static refusal from temporary worker errors", async () => {
    await expect(prepareHubHtml("<section>".repeat(1025), preview)).rejects.toBeInstanceOf(
      StaticSanitiseError,
    );
    // Invalid capability metadata makes the sandbox throw inside the worker.
    const broken = { capabilities: ["state"] };
    await expect(prepareHubHtml(page, { ...preview, ...broken })).rejects.toMatchObject({
      name: "HtmlRenderError",
      reason: "worker_error",
    });
    await expect(prepareHubHtml(page, { mode: "interactive", ...broken })).rejects.toBeInstanceOf(
      HtmlRenderError,
    );
    expect(await prepareHubHtml(page, preview)).toEqual(prepareArtifactHtml(page, preview));
  });

  it("terminates expired work before reusing the renderer", async () => {
    const deadline = new AbortController();
    const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    const original = Worker.prototype.terminate;
    let finish = () => {};
    const termination = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const terminate = vi.spyOn(Worker.prototype, "terminate").mockImplementationOnce(async function (
      this: Worker,
    ) {
      const code = await original.call(this);
      await termination;
      return code;
    });
    const work = prepareHubHtml(page, preview);
    const next = prepareHubHtml(page, preview);
    const settled = Promise.allSettled([work, next]);
    try {
      await Promise.resolve();
      deadline.abort();
      await setImmediate();
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(timer).toHaveBeenCalledWith(10_000);
      expect(timer).toHaveBeenCalledTimes(1);
    } finally {
      finish();
      await settled;
      terminate.mockRestore();
      timer.mockRestore();
    }
    await expect(work).rejects.toMatchObject({ name: "HtmlRenderError", reason: "timeout" });
    await expect(next).resolves.toMatchObject(preview);
  });

  it("expires queued requests on a separate clock before any worker is available", async () => {
    const controller = new AbortController();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const active = prepareHubHtml(page, preview, controller.signal);
    const queued = prepareHubHtml(page, preview);
    const settled = Promise.allSettled([active, queued]);
    try {
      vi.advanceTimersByTime(14_999);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      controller.abort();
      vi.useRealTimers();
      await settled;
    }
    await expect(queued).rejects.toMatchObject({ name: "HtmlRenderError", reason: "queue_timeout" });
  });

  it("bounds both queued requests and their input, cancelling queued and active requests", async () => {
    const running = new AbortController();
    const waiting = new AbortController();
    const active = prepareHubHtml(page, preview, running.signal);
    const requests = Array.from({ length: 64 }, () => prepareHubHtml(page, preview, waiting.signal));
    const results = Promise.allSettled([active, ...requests]);
    const busy = { name: "HtmlRenderError", reason: "busy" };
    await expect(prepareHubHtml(page, preview)).rejects.toMatchObject(busy);
    waiting.abort();
    const another = new AbortController();
    const large = "x".repeat(5 * 1024 * 1024);
    const next = Promise.allSettled(
      Array.from({ length: 3 }, () => prepareHubHtml(large, preview, another.signal)),
    );
    await expect(prepareHubHtml(large, preview)).rejects.toMatchObject(busy);
    another.abort();
    running.abort();
    for (const outcome of [...(await results), ...(await next)]) {
      expect(outcome).toMatchObject({ status: "rejected", reason: { name: "AbortError" } });
    }
    await expect(prepareHubHtml(page, preview)).resolves.toMatchObject(preview);
  });
});
