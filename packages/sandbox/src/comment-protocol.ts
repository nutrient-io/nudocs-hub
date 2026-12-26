export const COMMENT_CHANNEL = "html-comment-anchors";
// Outside the JSON geometry protocol: an artifact can affect how geometry objects serialize.
export const LINK_ACTIVATION_PREFIX = "open-preview-link\n";
export const MAX_COMMENT_POINTS = 2001;
export const MAX_COMMENT_REQUEST_CHARS = 1_500_000;
export const MAX_COMMENT_EVENT_CHARS = 350_000;
export const MAX_COMMENT_QUOTE_CHARS = 1000;
export const MAX_COMMENT_CONTEXT_CHARS = 64;

// Keep these shapes in step with core's CommentAnchor (packages/core/src/comment-anchor.ts).
/** A passage: its own words and a little context on each side (W3C TextQuoteSelector). */
export interface TextQuote {
  exact: string;
  prefix?: string;
  suffix?: string;
}

export interface TextCommentAnchor {
  kind: "text";
  text: TextQuote;
}

/** An element point in the page, optionally with the passage selected inside the element. */
export interface HtmlCommentAnchor {
  kind: "html";
  path: number[];
  id?: string;
  tag?: string;
  x: number;
  y: number;
  text?: TextQuote;
}

export type CommentAnchor = TextCommentAnchor | HtmlCommentAnchor;

/** A match in one snapshot of this page. Never send a previous version's text into this frame. */
export interface PassageRange {
  kind: "passage";
  revision: number;
  start: number;
  end: number;
}

export interface CommentPoint {
  /** Index in the current watch request. */
  index: number;
  x: number;
  y: number;
  /** The element's border box clipped to the artifact viewport. Canvas pins have no box. */
  bounds?: { left: number; top: number; width: number; height: number };
  /**
   * The anchor's passage was found and is highlighted in the page: the point is the top-right
   * corner of the passage's last visible line, where its marker sits like a footnote mark.
   */
  text?: true;
  /** The browser cannot tint the passage (no CSS Custom Highlight API): only the marker shows it. */
  plain?: true;
  /** Current element of the selected carry, for comparing its location after matching. */
  location?: HtmlCommentAnchor;
}

export type CommentEvent =
  | { kind: "ready" }
  /** Bounded plain text from the displayed page, used only for matching in the app. */
  | { kind: "passages"; revision: number; text: string }
  | { kind: "picked"; request: number; anchor: HtmlCommentAnchor; x: number; y: number }
  | { kind: "cancelled"; request: number }
  | { kind: "positions"; request: number; points: CommentPoint[] }
  | { kind: "selection"; quote: string; anchor: HtmlCommentAnchor; x: number; y: number }
  | { kind: "selection_cleared" }
  /** A highlighted passage was clicked: `index` in the current watch request. */
  | { kind: "activate"; request: number; index: number }
  /** A click in the page that was not on a highlighted passage and selected nothing. */
  | { kind: "dismiss" }
  /** The pointer moved onto a highlighted passage (`index` in the watch request) or off them all. */
  | { kind: "hover"; request: number; index: number | null }
  /** The anchors in the watch request whose passage the page could not find, after each search. */
  | { kind: "missing"; request: number; indexes: number[] };

export type CommentCommand =
  | { kind: "placement"; request: number | null }
  /** Drop the page's text selection: a comment on it has started and its highlight shows it. */
  | { kind: "clear_selection" }
  /** Keep blank room after the page's last line for the app's dock while it is at the bottom. */
  | { kind: "end_space"; on: boolean }
  | {
      kind: "watch";
      request: number;
      anchors: readonly (CommentAnchor | PassageRange)[];
      /** Report the page's flattened text when it changes, even when pins are hidden. */
      passages?: boolean;
      /** Scroll this anchor into view. */
      reveal?: number;
      /** Highlight this anchor's passage as the one being looked at. */
      active?: number;
    };

const requestId = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const pixel = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 100_000;
const ratio = (n: unknown) => typeof n === "number" && n >= 0 && n <= 1;

function validBounds(bounds: CommentPoint["bounds"]): boolean {
  return (
    bounds === undefined ||
    (bounds !== null &&
      pixel(bounds.left) &&
      pixel(bounds.top) &&
      pixel(bounds.width) &&
      bounds.width > 0 &&
      pixel(bounds.height) &&
      bounds.height > 0)
  );
}

function decodeTextQuote(value: unknown): TextQuote | null {
  if (!value || typeof value !== "object") return null;
  const { exact, prefix, suffix } = value as TextQuote;
  const context = (s: unknown) =>
    s === undefined || (typeof s === "string" && s.length <= MAX_COMMENT_CONTEXT_CHARS);
  if (
    typeof exact !== "string" ||
    exact.trim().length === 0 ||
    exact.length > MAX_COMMENT_QUOTE_CHARS ||
    !context(prefix) ||
    !context(suffix)
  )
    return null;
  return { exact, ...(prefix ? { prefix } : {}), ...(suffix ? { suffix } : {}) };
}

// Keep these bounds in step with core's persisted comment anchor shape.
function decodeAnchor(value: unknown): HtmlCommentAnchor | null {
  if (!value || typeof value !== "object") return null;
  const { kind, path, id, tag, x, y } = value as HtmlCommentAnchor;
  const rawText = (value as HtmlCommentAnchor).text;
  const text = rawText === undefined ? undefined : decodeTextQuote(rawText);
  if (
    kind !== "html" ||
    text === null ||
    !Array.isArray(path) ||
    path.length > 64 ||
    !path.every((index) => requestId(index) && index <= 65535) ||
    (id !== undefined && (typeof id !== "string" || !/^[\w:.-]{1,128}$/.test(id))) ||
    (tag === undefined
      ? path.length > 0 || id !== undefined
      : typeof tag !== "string" || !/^[a-z][\w.-]{0,63}$/i.test(tag)) ||
    !ratio(x) ||
    !ratio(y)
  )
    return null;
  return {
    kind,
    path,
    x,
    y,
    ...(id !== undefined ? { id } : {}),
    ...(tag !== undefined ? { tag } : {}),
    ...(text ? { text } : {}),
  };
}

export function decodeCommentEvent(json: string): CommentEvent | null {
  if (json.length > MAX_COMMENT_EVENT_CHARS) return null;
  try {
    const event = JSON.parse(json) as CommentEvent;
    if (event.kind === "ready") return { kind: "ready" };
    if (event.kind === "passages") {
      return requestId(event.revision) && typeof event.text === "string"
        ? { kind: "passages", revision: event.revision, text: event.text }
        : null;
    }
    if (event.kind === "selection_cleared") return { kind: "selection_cleared" };
    if (event.kind === "dismiss") return { kind: "dismiss" };
    if (event.kind === "selection") {
      if (
        typeof event.quote === "string" &&
        event.quote.length > 0 &&
        event.quote.length <= MAX_COMMENT_QUOTE_CHARS &&
        pixel(event.x) &&
        pixel(event.y)
      ) {
        const anchor = decodeAnchor(event.anchor);
        if (anchor) return { kind: "selection", quote: event.quote, anchor, x: event.x, y: event.y };
      }
      return null;
    }
    if (!requestId(event.request)) return null;
    if (event.kind === "cancelled") return { kind: event.kind, request: event.request };
    if (event.kind === "missing") {
      return Array.isArray(event.indexes) &&
        event.indexes.length <= MAX_COMMENT_POINTS &&
        event.indexes.every((i) => requestId(i) && i < MAX_COMMENT_POINTS)
        ? { kind: event.kind, request: event.request, indexes: event.indexes }
        : null;
    }
    if (event.kind === "hover") {
      return event.index === null || (requestId(event.index) && event.index < MAX_COMMENT_POINTS)
        ? { kind: event.kind, request: event.request, index: event.index }
        : null;
    }
    if (event.kind === "activate") {
      return requestId(event.index) && event.index < MAX_COMMENT_POINTS
        ? { kind: event.kind, request: event.request, index: event.index }
        : null;
    }
    if (event.kind === "picked" && pixel(event.x) && pixel(event.y)) {
      const anchor = decodeAnchor(event.anchor);
      if (anchor) return { kind: event.kind, request: event.request, anchor, x: event.x, y: event.y };
    }
    if (
      event.kind === "positions" &&
      Array.isArray(event.points) &&
      event.points.length <= MAX_COMMENT_POINTS &&
      event.points.every(
        (p) =>
          p &&
          requestId(p.index) &&
          p.index < MAX_COMMENT_POINTS &&
          pixel(p.x) &&
          pixel(p.y) &&
          validBounds(p.bounds) &&
          (p.location === undefined || (p.text === true && decodeAnchor(p.location) && !p.location.text)) &&
          (p.text === undefined || p.text === true) &&
          (p.plain === undefined || p.plain === true),
      )
    )
      return event;
  } catch {
    // The artifact frame can send arbitrary data.
  }
  return null;
}
