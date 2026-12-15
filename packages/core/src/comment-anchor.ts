/** Most characters of an anchor's quoted text (`exact`), the same bound as a thread's quote. */
export const MAX_ANCHOR_EXACT_CHARS = 1000;
/** Most characters of the context kept on each side of the quoted text. */
export const MAX_ANCHOR_CONTEXT_CHARS = 64;

/**
 * A passage of text, located by its own words and a little context on each side (the W3C Web
 * Annotation TextQuoteSelector). A viewer finds `exact` in the document; `prefix` and `suffix`
 * choose between repeats.
 */
export interface TextQuote {
  exact: string;
  prefix?: string;
  suffix?: string;
}

/** A passage anywhere in the version, in any format: what a thread's `quote` always meant. */
export interface TextCommentAnchor {
  kind: "text";
  text: TextQuote;
}

/**
 * A place in an HTML version: an element (by child indices from the body, or from an element
 * with an id), a point in its border box as fractions of its size, and optionally the passage
 * selected inside it. With `text`, a viewer highlights the passage and looks for it in the element
 * first, then in the whole page; the point is the fallback.
 */
export interface HtmlCommentAnchor {
  kind: "html";
  /** Element child indices from the body, or from the element named by id. */
  path: number[];
  /** A stable starting element when the artifact provides an id. */
  id?: string;
  /** An empty path with no id or tag identifies the document canvas. */
  tag?: string;
  x: number;
  y: number;
  text?: TextQuote;
}

/** Where a thread points in its version. Viewers resolve it; the hub checks only its shape. */
export type CommentAnchor = TextCommentAnchor | HtmlCommentAnchor;

/** The element point as stored in `html_anchor` before `anchor` existed (migration 0032). */
export type LegacyHtmlCommentAnchor = Omit<HtmlCommentAnchor, "kind" | "text">;

const ratio = (n: unknown) => typeof n === "number" && n >= 0 && n <= 1;
const onlyKeys = (value: object, keys: readonly string[]) =>
  Object.keys(value).every((k) => keys.includes(k));
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const codePoints = (s: string) => [...s].length;

export function isTextQuote(value: unknown): value is TextQuote {
  if (!isObject(value) || !onlyKeys(value, ["exact", "prefix", "suffix"])) return false;
  const { exact, prefix, suffix } = value;
  // Postgres refuses NUL inside jsonb text.
  const context = (s: unknown) =>
    s === undefined ||
    (typeof s === "string" && codePoints(s) <= MAX_ANCHOR_CONTEXT_CHARS && !s.includes("\u0000"));
  return (
    typeof exact === "string" &&
    exact.trim().length > 0 &&
    !exact.includes("\u0000") &&
    codePoints(exact) <= MAX_ANCHOR_EXACT_CHARS &&
    context(prefix) &&
    context(suffix)
  );
}

function isElementPoint(value: Record<string, unknown>): boolean {
  const { path, id, tag, x, y } = value;
  return (
    Array.isArray(path) &&
    path.length <= 64 &&
    Array.from(path).every((index) => Number.isInteger(index) && index >= 0 && index <= 65535) &&
    (id === undefined || (typeof id === "string" && /^[\w:.-]{1,128}$/.test(id))) &&
    (tag === undefined
      ? path.length === 0 && id === undefined
      : typeof tag === "string" && /^[a-z][\w.-]{0,63}$/i.test(tag)) &&
    ratio(x) &&
    ratio(y)
  );
}

/** The pre-`kind` element point (0032), still accepted from clients that predate `anchor`. */
export function isLegacyHtmlCommentAnchor(value: unknown): value is LegacyHtmlCommentAnchor {
  return isObject(value) && onlyKeys(value, ["path", "id", "tag", "x", "y"]) && isElementPoint(value);
}

export function isCommentAnchor(value: unknown): value is CommentAnchor {
  if (!isObject(value)) return false;
  if (value.kind === "text") return onlyKeys(value, ["kind", "text"]) && isTextQuote(value.text);
  if (value.kind === "html") {
    return (
      onlyKeys(value, ["kind", "path", "id", "tag", "x", "y", "text"]) &&
      isElementPoint(value) &&
      (value.text === undefined || isTextQuote(value.text))
    );
  }
  return false;
}

/** A new anchor or a legacy element point, as a client may send either. Null when neither. */
export function parseCommentAnchor(value: unknown): CommentAnchor | null {
  if (isCommentAnchor(value)) return value;
  if (isLegacyHtmlCommentAnchor(value)) return { kind: "html", ...value };
  return null;
}

/**
 * A thread's anchor from its stored columns: `anchor` when set; otherwise built from the columns
 * an older release wrote (`html_anchor`, `quote`), as migration 0034 backfills them.
 */
export function storedCommentAnchor(row: {
  anchor: CommentAnchor | null;
  htmlAnchor: LegacyHtmlCommentAnchor | null;
  quote: string | null;
}): CommentAnchor | null {
  if (row.anchor) return row.anchor;
  const text = row.quote ? { exact: row.quote } : undefined;
  if (row.htmlAnchor) return { kind: "html", ...row.htmlAnchor, ...(text ? { text } : {}) };
  return text ? { kind: "text", text } : null;
}

/** The columns an older release reads, kept in step with `anchor` while both exist. */
export function legacyColumns(anchor: CommentAnchor | null): {
  quote: string | null;
  htmlAnchor: LegacyHtmlCommentAnchor | null;
} {
  if (!anchor) return { quote: null, htmlAnchor: null };
  const quote = anchor.text?.exact ?? null;
  if (anchor.kind === "text") return { quote, htmlAnchor: null };
  const { kind: _kind, text: _text, ...point } = anchor;
  return { quote, htmlAnchor: point };
}

/** The anchor once the thread's quoted passage is removed: a text anchor goes entirely. */
export function withoutText(anchor: CommentAnchor | null): CommentAnchor | null {
  if (!anchor || anchor.kind === "text") return null;
  const { text: _text, ...rest } = anchor;
  return rest;
}
