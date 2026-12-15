import { describe, expect, it, vi } from "vitest";
import {
  isViewerNoticeVisible,
  VIEWER_NOTICE_TEXT,
  type ViewerNoticeElement,
  type ViewerNoticeRect,
  type ViewerNoticeStyle,
  type ViewerNoticeView,
} from "./viewerNotice";

function makeNotice(
  overrides: {
    isConnected?: boolean;
    textContent?: string | null;
    style?: Partial<ViewerNoticeStyle>;
    rect?: Partial<ViewerNoticeRect>;
    viewport?: { innerWidth: number; innerHeight: number };
    checkVisibility?: ViewerNoticeElement["checkVisibility"];
    elementFromPoint?: (
      x: number,
      y: number,
      self: ViewerNoticeElement,
    ) => Element | ViewerNoticeElement | null;
    contains?: ViewerNoticeElement["contains"];
    noView?: boolean;
  } = {},
) {
  const style: ViewerNoticeStyle = {
    display: "flex",
    visibility: "visible",
    opacity: "1",
    ...overrides.style,
  };
  const rect: ViewerNoticeRect = {
    top: 120,
    left: 24,
    bottom: 164,
    right: 824,
    width: 800,
    height: 44,
    ...overrides.rect,
  };
  const view: ViewerNoticeView = {
    innerWidth: overrides.viewport?.innerWidth ?? 1280,
    innerHeight: overrides.viewport?.innerHeight ?? 800,
    getComputedStyle: () => style,
  };
  const el: ViewerNoticeElement = {
    isConnected: overrides.isConnected ?? true,
    textContent: overrides.textContent === undefined ? VIEWER_NOTICE_TEXT : overrides.textContent,
    ownerDocument: overrides.noView
      ? { defaultView: null }
      : {
          defaultView: view,
          ...(overrides.elementFromPoint
            ? { elementFromPoint: (x: number, y: number) => overrides.elementFromPoint?.(x, y, el) ?? null }
            : {}),
        },
    ...(overrides.checkVisibility ? { checkVisibility: overrides.checkVisibility } : {}),
    ...(overrides.contains ? { contains: overrides.contains } : {}),
    getBoundingClientRect: () => rect,
  };
  return { el, view };
}

describe("isViewerNoticeVisible", () => {
  it("returns true for a connected, visible, in-viewport banner with the exact notice text", () => {
    const checkVisibility = vi.fn(() => true);
    const { el } = makeNotice({ checkVisibility });
    expect(isViewerNoticeVisible(el)).toBe(true);
    expect(checkVisibility).toHaveBeenCalledWith({ checkOpacity: true, checkVisibilityCSS: true });
  });

  it("still returns true when partially clipped at the viewport edge or without checkVisibility", () => {
    const { el } = makeNotice({
      rect: { top: -12, bottom: 32, left: 24, right: 824, width: 800, height: 44 },
    });
    expect(isViewerNoticeVisible(el)).toBe(true);
  });

  it("returns false when null, disconnected, or missing a view", () => {
    expect(isViewerNoticeVisible(null)).toBe(false);
    expect(isViewerNoticeVisible(makeNotice({ isConnected: false }).el)).toBe(false);
    expect(isViewerNoticeVisible(makeNotice({ noView: true }).el)).toBe(false);
  });

  it("returns false when the notice text is missing or altered", () => {
    expect(isViewerNoticeVisible(makeNotice({ textContent: null }).el)).toBe(false);
    expect(isViewerNoticeVisible(makeNotice({ textContent: "" }).el)).toBe(false);
    expect(isViewerNoticeVisible(makeNotice({ textContent: "Some other banner." }).el)).toBe(false);
  });

  it("returns false when hidden via CSS display, visibility, opacity, or checkVisibility", () => {
    expect(isViewerNoticeVisible(makeNotice({ style: { display: "none" } }).el)).toBe(false);
    expect(isViewerNoticeVisible(makeNotice({ style: { visibility: "hidden" } }).el)).toBe(false);
    expect(isViewerNoticeVisible(makeNotice({ style: { visibility: "collapse" } }).el)).toBe(false);
    expect(isViewerNoticeVisible(makeNotice({ style: { opacity: "0" } }).el)).toBe(false);
    expect(isViewerNoticeVisible(makeNotice({ style: { opacity: "0.0" } }).el)).toBe(false);
    expect(isViewerNoticeVisible(makeNotice({ style: { opacity: "" } }).el)).toBe(false);
    expect(isViewerNoticeVisible(makeNotice({ checkVisibility: () => false }).el)).toBe(false);
  });

  it("returns false when the banner has zero width or zero height", () => {
    expect(isViewerNoticeVisible(makeNotice({ rect: { width: 0 } }).el)).toBe(false);
    expect(isViewerNoticeVisible(makeNotice({ rect: { height: 0 } }).el)).toBe(false);
  });

  it("returns false when scrolled completely off-screen or only a tiny sliver remains in the viewport", () => {
    // Above the viewport
    expect(isViewerNoticeVisible(makeNotice({ rect: { top: -60, bottom: 0 } }).el)).toBe(false);
    expect(isViewerNoticeVisible(makeNotice({ rect: { top: -80, bottom: -36 } }).el)).toBe(false);
    // Below the viewport (innerHeight = 800)
    expect(isViewerNoticeVisible(makeNotice({ rect: { top: 800, bottom: 844 } }).el)).toBe(false);
    // Left of the viewport
    expect(isViewerNoticeVisible(makeNotice({ rect: { left: -800, right: 0 } }).el)).toBe(false);
    // Right of the viewport (innerWidth = 1280)
    expect(isViewerNoticeVisible(makeNotice({ rect: { left: 1280, right: 2080 } }).el)).toBe(false);
    // Less than half the height or width visible (sliver)
    expect(isViewerNoticeVisible(makeNotice({ rect: { top: -40, bottom: 4, height: 44 } }).el)).toBe(false);
    expect(isViewerNoticeVisible(makeNotice({ rect: { top: 790, bottom: 834, height: 44 } }).el)).toBe(false);
    expect(isViewerNoticeVisible(makeNotice({ rect: { left: -600, right: 200, width: 800 } }).el)).toBe(
      false,
    );
  });

  it("verifies non-occlusion via elementFromPoint against sticky headers and overlapping elements", () => {
    const header = { tagName: "HEADER" } as unknown as Element;
    const child = { tagName: "SPAN" } as unknown as Element;

    // Unoccluded: every sample point hits the notice element itself.
    expect(
      isViewerNoticeVisible(
        makeNotice({
          rect: { top: 64, bottom: 108, left: 24, right: 824, width: 800, height: 44 },
          elementFromPoint: (_x, y, self) => (y < 64 ? header : self),
        }).el,
      ),
    ).toBe(true);

    // Unoccluded when elementFromPoint returns a child inside the notice element.
    expect(
      isViewerNoticeVisible(
        makeNotice({
          rect: { top: 64, bottom: 108, left: 24, right: 824, width: 800, height: 44 },
          elementFromPoint: () => child,
          contains: (node) => node === child,
        }).el,
      ),
    ).toBe(true);

    // Completely occluded behind a 64px sticky header (0 < rect.bottom <= 64).
    expect(
      isViewerNoticeVisible(
        makeNotice({
          rect: { top: 16, bottom: 60, left: 24, right: 824, width: 800, height: 44 },
          elementFromPoint: (_x, y, self) => (y < 64 ? header : self),
        }).el,
      ),
    ).toBe(false);

    // Partially occluded behind a 64px sticky header (upper band covered, bottom peeking below).
    expect(
      isViewerNoticeVisible(
        makeNotice({
          rect: { top: 44, bottom: 88, left: 24, right: 824, width: 800, height: 44 },
          elementFromPoint: (_x, y, self) => (y < 64 ? header : self),
        }).el,
      ),
    ).toBe(false);

    // Occluded by an overlay covering the left text region.
    const overlay = { tagName: "DIV" } as unknown as Element;
    expect(
      isViewerNoticeVisible(
        makeNotice({
          rect: { top: 120, bottom: 164, left: 24, right: 824, width: 800, height: 44 },
          elementFromPoint: (x, _y, self) => (x < 200 ? overlay : self),
        }).el,
      ),
    ).toBe(false);

    // Fails closed if elementFromPoint returns null.
    expect(
      isViewerNoticeVisible(
        makeNotice({
          elementFromPoint: () => null,
        }).el,
      ),
    ).toBe(false);
  });
});
