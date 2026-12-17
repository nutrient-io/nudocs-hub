import { setImmediate } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { HtmlMarkdownProducer, htmlToMarkdown } from "../src/renditions/html-markdown.js";
import type { RenditionInput } from "../src/renditions/types.js";

function page(html: string, signal?: AbortSignal): RenditionInput {
  return {
    bytes: new TextEncoder().encode(html),
    mediaType: "text/html",
    itemKind: "html",
    kind: "markdown",
    signal,
  };
}

describe("local HTML rendition isolation", () => {
  it("yields to the server while converting a full 5 MiB report and caps output inside the worker", async () => {
    const size = 5 * 1024 * 1024;
    const line = "2026 Q1 revenue report\n";
    const body = line.repeat(Math.ceil(size / line.length)).slice(0, size - "<pre></pre>".length);
    const source = page(`<pre>${body}</pre>`);
    expect(source.bytes.length).toBe(size);
    const result = new HtmlMarkdownProducer({ maxOutputBytes: 1024 }).produce(source);
    expect(await Promise.race([setImmediate("yielded"), result.then(() => "complete")])).toBe("yielded");
    const output = await result;
    expect(output.truncated).toBe(true);
    expect(output.bytes.length).toBeLessThanOrEqual(1024);
    expect(new TextDecoder().decode(output.bytes)).toContain("2026 Q1 revenue report");
    expect(source.bytes.length).toBe(size);
  });

  it("preserves v3 preformatted text, barriers, implied ends and table whitespace", async () => {
    const source =
      "<head><title>header</title><body><ul><li>One<li>Two</ul>" +
      "<div hidden><div>hidden</div><div>also hidden</div></div>" +
      "<pre>\n  A  B  \n</pre><table><tr><th>C<tr><td>A<br> B</table>";
    const producer = new HtmlMarkdownProducer();
    expect(producer.producerVersion).toBe("3");
    const expected = "- One\n- Two\n\n```\n  A  B\n```\n\n| C |\n| --- |\n| A B |\n";
    expect(htmlToMarkdown(source)).toBe(expected);
    expect(new TextDecoder().decode((await producer.produce(page(source))).bytes)).toBe(expected);
  });

  it("rejects excessive nesting instead of returning misleading partial content", async () => {
    const producer = new HtmlMarkdownProducer();
    await expect(producer.produce(page("<div>".repeat(8193)))).rejects.toMatchObject({
      name: "RenditionProducerError",
      kind: "rejected",
    });
  });

  it("enforces the deadline and releases the worker slot", async () => {
    const short = new HtmlMarkdownProducer({ timeoutMs: 1 });
    await expect(short.produce(page("<p>example</p>"))).rejects.toMatchObject({ name: "TimeoutError" });
    await expect(new HtmlMarkdownProducer().produce(page("<p>next</p>"))).resolves.toBeDefined();
  });

  it("serves a burst of 60 conversions across instances without failing healthy documents", async () => {
    const jobs = Array.from({ length: 60 }, (_, i) =>
      new HtmlMarkdownProducer().produce(page(`<p>Report ${i}</p>`)),
    );
    const results = await Promise.allSettled(jobs);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(0);
    for (const [i, result] of results.entries()) {
      if (result.status === "fulfilled")
        expect(new TextDecoder().decode(result.value.bytes)).toBe(`Report ${i}\n`);
    }
  });

  it("waits FIFO on its own clock, expires stale work and immediately reuses slots", async () => {
    const producer = new HtmlMarkdownProducer();
    let release = () => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.useFakeTimers();
    try {
      const occupied = [producer.withCapacity(() => hold), producer.withCapacity(() => hold)];
      const order: number[] = [];
      const stale = producer.withCapacity(async () => order.push(0));
      await vi.advanceTimersByTimeAsync(55_000);
      const fresh = [1, 2, 3].map((id) => producer.withCapacity(async () => order.push(id)));
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(stale).resolves.toBeUndefined();
      expect(order).toEqual([]);
      release();
      await Promise.all([...occupied, ...fresh]);
      expect(order).toEqual([1, 2, 3]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      release();
      vi.useRealTimers();
    }
  });

  it("bounds waiting direct inputs by their backing buffers and releases the budget on abort", async () => {
    const producer = new HtmlMarkdownProducer();
    const controller = new AbortController();
    const source = {
      ...page("ok", controller.signal),
      bytes: new Uint8Array(5 * 1024 * 1024).subarray(0, 2),
    };
    const calls = Array.from({ length: 14 }, () => producer.produce(source));
    const cancelled = Promise.allSettled(calls);
    await expect(producer.produce(source)).rejects.toThrow("HTML conversion busy");
    controller.abort();
    expect((await cancelled).every((r) => r.status === "rejected" && r.reason.name === "AbortError")).toBe(
      true,
    );
  });

  it("bounds concurrent work across instances and cancels both queued and running calls", async () => {
    const controller = new AbortController();
    const source = page("<p>example</p>", controller.signal);
    const requests = Array.from({ length: 66 }, () => new HtmlMarkdownProducer().produce(source));
    const producer = new HtmlMarkdownProducer();
    await expect(producer.produce(source)).rejects.toThrow("HTML conversion busy");
    const cancelled = requests.map((r) => expect(r).rejects.toMatchObject({ name: "AbortError" }));
    controller.abort();
    await Promise.all(cancelled);
    await expect(producer.produce(source)).rejects.toMatchObject({ name: "AbortError" });
    await expect(producer.produce(page("<p>next</p>"))).resolves.toBeDefined();
  });
});
