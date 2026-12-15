// Keyboard shortcuts for the full-screen item page:
// - `d`: toggle the slide-over chrome drawer
// - `c`: open the chrome drawer straight to Comments
// - `s`: open the Share dialog (owner only)
// - `?`: toggle the keyboard shortcuts legend
// - `Escape`: close shortcuts legend first, else existing drawer Escape handler
//
// Strictly suppressed when modifier keys are held, focus is inside an editable element,
// or another modal dialog is open.

import { useEffect } from "react";

export interface ItemShortcutsOptions {
  enabled: boolean;
  canShare: boolean;
  shortcutsOpen: boolean;
  onToggleChrome: () => void;
  onOpenComments: () => void;
  onOpenShare: () => void;
  onToggleShortcuts: () => void;
  onCloseShortcuts: () => void;
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as {
    tagName?: string;
    isContentEditable?: boolean;
    getAttribute?: (name: string) => string | null;
  };
  if (el.isContentEditable) return true;
  const tag = el.tagName?.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  const role = el.getAttribute?.("role");
  return role === "textbox" || role === "searchbox" || role === "combobox";
}

export function handleItemShortcutKey(
  event: {
    key: string;
    metaKey: boolean;
    ctrlKey: boolean;
    altKey: boolean;
    target: EventTarget | null;
    preventDefault: () => void;
  },
  opts: ItemShortcutsOptions,
  hasOtherDialogOpen: () => boolean,
): boolean {
  if (!opts.enabled) return false;
  if (event.metaKey || event.ctrlKey || event.altKey) return false;

  if (event.key === "Escape" && opts.shortcutsOpen) {
    event.preventDefault();
    opts.onCloseShortcuts();
    return true;
  }

  if (isEditableTarget(event.target)) return false;
  if (opts.shortcutsOpen) {
    if (event.key === "?") {
      event.preventDefault();
      opts.onToggleShortcuts();
      return true;
    }
    return false;
  }
  if (hasOtherDialogOpen()) return false;

  switch (event.key) {
    case "d":
    case "D":
      event.preventDefault();
      opts.onToggleChrome();
      return true;
    case "c":
    case "C":
      event.preventDefault();
      opts.onOpenComments();
      return true;
    case "s":
    case "S":
      if (!opts.canShare) return false;
      event.preventDefault();
      opts.onOpenShare();
      return true;
    case "?":
      event.preventDefault();
      opts.onToggleShortcuts();
      return true;
    default:
      return false;
  }
}

export function useItemShortcuts(opts: ItemShortcutsOptions): void {
  const {
    enabled,
    canShare,
    shortcutsOpen,
    onToggleChrome,
    onOpenComments,
    onOpenShare,
    onToggleShortcuts,
    onCloseShortcuts,
  } = opts;

  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (e: KeyboardEvent) => {
      handleItemShortcutKey(
        e,
        {
          enabled,
          canShare,
          shortcutsOpen,
          onToggleChrome,
          onOpenComments,
          onOpenShare,
          onToggleShortcuts,
          onCloseShortcuts,
        },
        () => Boolean(document.querySelector('[role="dialog"], [data-testid="confirm-dialog"]')),
      );
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    enabled,
    canShare,
    shortcutsOpen,
    onToggleChrome,
    onOpenComments,
    onOpenShare,
    onToggleShortcuts,
    onCloseShortcuts,
  ]);
}
