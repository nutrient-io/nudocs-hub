import { describe, expect, it, vi } from "vitest";
import { handleItemShortcutKey, type ItemShortcutsOptions } from "./useItemShortcuts";

function makeOpts(overrides: Partial<ItemShortcutsOptions> = {}): ItemShortcutsOptions {
  return {
    enabled: true,
    canShare: true,
    shortcutsOpen: false,
    onToggleChrome: vi.fn(),
    onOpenComments: vi.fn(),
    onOpenShare: vi.fn(),
    onToggleShortcuts: vi.fn(),
    onCloseShortcuts: vi.fn(),
    ...overrides,
  };
}

function key(
  k: string,
  overrides: Partial<{
    metaKey: boolean;
    ctrlKey: boolean;
    altKey: boolean;
    target: EventTarget | null;
  }> = {},
) {
  return {
    key: k,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    target: { tagName: "BODY" } as unknown as EventTarget,
    preventDefault: vi.fn(),
    ...overrides,
  };
}

describe("handleItemShortcutKey (W1.5)", () => {
  it("dispatches d, c, s, and ? when active and not typing", () => {
    const opts = makeOpts();
    expect(handleItemShortcutKey(key("d"), opts, () => false)).toBe(true);
    expect(opts.onToggleChrome).toHaveBeenCalledTimes(1);

    expect(handleItemShortcutKey(key("c"), opts, () => false)).toBe(true);
    expect(opts.onOpenComments).toHaveBeenCalledTimes(1);

    expect(handleItemShortcutKey(key("s"), opts, () => false)).toBe(true);
    expect(opts.onOpenShare).toHaveBeenCalledTimes(1);

    expect(handleItemShortcutKey(key("?"), opts, () => false)).toBe(true);
    expect(opts.onToggleShortcuts).toHaveBeenCalledTimes(1);
  });

  it("ignores keys inside inputs, with modifiers, when disabled, or when another dialog is open", () => {
    const opts = makeOpts();
    expect(
      handleItemShortcutKey(
        key("d", { target: { tagName: "TEXTAREA" } as unknown as EventTarget }),
        opts,
        () => false,
      ),
    ).toBe(false);
    expect(handleItemShortcutKey(key("d", { metaKey: true }), opts, () => false)).toBe(false);
    expect(handleItemShortcutKey(key("d"), opts, () => true)).toBe(false);
    expect(handleItemShortcutKey(key("d"), makeOpts({ enabled: false }), () => false)).toBe(false);
    expect(handleItemShortcutKey(key("s"), makeOpts({ canShare: false }), () => false)).toBe(false);
  });

  it("closes the shortcuts dialog on Escape or ?", () => {
    const opts = makeOpts({ shortcutsOpen: true });
    expect(handleItemShortcutKey(key("Escape"), opts, () => true)).toBe(true);
    expect(opts.onCloseShortcuts).toHaveBeenCalledTimes(1);
    expect(handleItemShortcutKey(key("d"), opts, () => true)).toBe(false);
    expect(handleItemShortcutKey(key("?"), opts, () => true)).toBe(true);
    expect(opts.onToggleShortcuts).toHaveBeenCalledTimes(1);
  });
});
