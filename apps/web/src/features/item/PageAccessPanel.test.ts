import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { whenIdle } from "./PageAccessPanel";

// The wait of a dropped read of the Page access tab (the next round of the final review): it
// listens to the query cache until the page's reads are idle, and the item page ending disposes
// of it, so no listener outlives the page while a read of the page's is paused or never ends.
describe("whenIdle", () => {
  const fetching = () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // A fetch that never ends, as one paused offline.
    void client.prefetchQuery({ queryKey: ["item", "itm_1"], queryFn: () => new Promise<never>(() => {}) });
    const idle = () => client.getQueryState(["item", "itm_1"])?.fetchStatus === "idle";
    return { cache: client.getQueryCache(), idle };
  };

  it("listens while the page's read is under way, and its disposer unsubscribes and resolves", async () => {
    const { cache, idle } = fetching();
    expect(idle()).toBe(false);
    expect(cache.hasListeners(), "no listener before the wait").toBe(false);
    const waits = new Set<() => void>();
    let ended = false;
    const wait = whenIdle(cache, idle, waits).then(() => {
      ended = true;
    });
    expect(cache.hasListeners(), "the wait listens to the cache").toBe(true);
    expect(waits.size).toBe(1);
    for (const dispose of [...waits]) dispose();
    await wait;
    expect(ended).toBe(true);
    expect(cache.hasListeners(), "no listener after the page has gone").toBe(false);
    expect(waits.size).toBe(0);
  });

  it("resolves at once, listening to nothing, when the page's reads are idle", async () => {
    const client = new QueryClient();
    const waits = new Set<() => void>();
    await whenIdle(client.getQueryCache(), () => true, waits);
    expect(client.getQueryCache().hasListeners()).toBe(false);
    expect(waits.size).toBe(0);
  });
});
