import { describe, expect, it, vi } from "vitest";
import { type BfcacheTarget, installBfcacheReloadGuard } from "./bfcacheGuard";

describe("installBfcacheReloadGuard", () => {
  it("reloads only when pageshow fires with persisted=true and unsubscribes cleanly", () => {
    const listeners = new Set<(event: { persisted: boolean }) => void>();
    const reload = vi.fn();
    const target: BfcacheTarget = {
      addEventListener: (_type, fn) => listeners.add(fn),
      removeEventListener: (_type, fn) => listeners.delete(fn),
      location: { reload },
    };

    const dispose = installBfcacheReloadGuard(target);
    expect(listeners.size).toBe(1);

    // Normal initial load (persisted: false) must NOT reload.
    for (const fn of listeners) fn({ persisted: false });
    expect(reload).not.toHaveBeenCalled();

    // BFCache restoration (persisted: true) MUST reload.
    for (const fn of listeners) fn({ persisted: true });
    expect(reload).toHaveBeenCalledTimes(1);

    dispose();
    expect(listeners.size).toBe(0);
  });
});
