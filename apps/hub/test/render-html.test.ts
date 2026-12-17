import { setImmediate } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { prepareArtifactHtml, StaticSanitiseError } from "@artifact-hub/sandbox";
import { describe, expect, it, vi } from "vitest";
import { HtmlRenderError, prepareHubHtml } from "../src/render-html.js";

const page = '<p id="intro">Summary 🌱</p><a href="#intro">Jump</a>';
const preview = { mode: "static" } as const;

describe("Hub HTML preparation", () => {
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
