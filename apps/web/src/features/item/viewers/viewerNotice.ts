// Hub-owned notice rendered above the sandboxed iframe while the `viewer` capability is effective
// (docs/ARCHITECTURE.md). Verified in the DOM and viewport right before the app page attaches
// `X-Hub-Viewer-Notice: 1` to a `viewer.*` bridge call, so a hidden, zero-size, altered or
// scrolled-off-screen banner cannot unlock caller identity.

export const VIEWER_NOTICE_TEXT = "This page can see your name and email.";

export interface ViewerNoticeRect {
  readonly top: number;
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
  readonly width: number;
  readonly height: number;
}

export interface ViewerNoticeStyle {
  readonly display: string;
  readonly visibility: string;
  readonly opacity: string;
}

export interface ViewerNoticeView {
  readonly innerWidth: number;
  readonly innerHeight: number;
  getComputedStyle(el: Element): ViewerNoticeStyle;
}

export interface ViewerNoticeDocument {
  readonly defaultView?: ViewerNoticeView | null;
  elementFromPoint?: (x: number, y: number) => Element | ViewerNoticeElement | null;
}

export interface ViewerNoticeElement {
  readonly isConnected: boolean;
  readonly textContent: string | null;
  readonly ownerDocument?: ViewerNoticeDocument | null;
  checkVisibility?: (options?: { checkOpacity?: boolean; checkVisibilityCSS?: boolean }) => boolean;
  contains?: (other: Node | ViewerNoticeElement | null) => boolean;
  getBoundingClientRect(): ViewerNoticeRect;
}

/**
 * True only when the hub-owned viewer notice element is mounted in the document, displays
 * `VIEWER_NOTICE_TEXT`, is visible by computed style and `checkVisibility` (when supported),
 * has a non-zero layout box with at least half its width and height inside the current viewport,
 * and is not occluded at sampled points across its visible band by any overlapping element
 * (such as a sticky header, modal, or overlay). Fails closed on any missing or non-finite
 * measurement.
 */
export function isViewerNoticeVisible(
  el: HTMLElement | ViewerNoticeElement | null,
  view?: ViewerNoticeView | null,
): boolean {
  if (!el?.isConnected) return false;
  const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
  if (!text.includes(VIEWER_NOTICE_TEXT)) return false;

  const doc = el.ownerDocument;
  const win = view ?? doc?.defaultView ?? (typeof window !== "undefined" ? window : null);
  if (!win) return false;

  const style = win.getComputedStyle(el as Element);
  if (style.display === "none" || style.visibility !== "visible") return false;
  const opacity = Number.parseFloat(style.opacity);
  if (!Number.isFinite(opacity) || opacity <= 0) return false;

  if (typeof el.checkVisibility === "function") {
    if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
  }

  const rect = el.getBoundingClientRect();
  if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width <= 0 || rect.height <= 0) {
    return false;
  }
  if (
    !Number.isFinite(rect.top) ||
    !Number.isFinite(rect.left) ||
    !Number.isFinite(rect.bottom) ||
    !Number.isFinite(rect.right)
  ) {
    return false;
  }
  if (
    !Number.isFinite(win.innerWidth) ||
    !Number.isFinite(win.innerHeight) ||
    win.innerWidth <= 0 ||
    win.innerHeight <= 0
  ) {
    return false;
  }

  const visibleLeft = Math.max(rect.left, 0);
  const visibleTop = Math.max(rect.top, 0);
  const visibleRight = Math.min(rect.right, win.innerWidth);
  const visibleBottom = Math.min(rect.bottom, win.innerHeight);
  const visibleWidth = visibleRight - visibleLeft;
  const visibleHeight = visibleBottom - visibleTop;
  if (visibleWidth <= 0 || visibleHeight <= 0) return false;
  if (visibleHeight < rect.height * 0.5 || visibleWidth < rect.width * 0.5) return false;

  if (typeof doc?.elementFromPoint === "function") {
    const isSelfOrDescendant = (hit: Element | ViewerNoticeElement | null): boolean =>
      hit === el || (hit !== null && typeof el.contains === "function" && el.contains(hit as Node));

    const xs = [visibleLeft + Math.min(visibleWidth * 0.2, 80), visibleLeft + visibleWidth * 0.5];
    const ys = [
      visibleTop + visibleHeight * 0.25,
      visibleTop + visibleHeight * 0.5,
      visibleTop + visibleHeight * 0.75,
    ];
    for (const x of xs) {
      for (const y of ys) {
        if (!isSelfOrDescendant(doc.elementFromPoint(x, y))) return false;
      }
    }
  }
  return true;
}
