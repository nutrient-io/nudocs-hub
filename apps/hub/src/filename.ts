// Content-Disposition values built from user-controlled titles (RFC 6266 with RFC 5987
// `filename*`). The result never contains CR, LF, quotes, backslashes, path separators or
// other control characters, so it cannot inject headers or name a path.

import type { Kind } from "./validate.js";

const EXTENSION: Record<Kind, string> = { html: ".html", pdf: ".pdf", docx: ".docx", xlsx: ".xlsx" };

/** C0/C1 controls, DEL, line and paragraph separators, bidi controls and the BOM. */
function isUnsafeChar(ch: string): boolean {
  const c = ch.codePointAt(0) ?? 0;
  return (
    c <= 0x1f ||
    (c >= 0x7f && c <= 0x9f) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x200e ||
    c === 0x200f ||
    (c >= 0x202a && c <= 0x202e) ||
    (c >= 0x2066 && c <= 0x2069) ||
    c === 0xfeff
  );
}

function sanitizeFilenameBase(raw: string, stripLeadingUnderscores: boolean): string {
  const cleaned = raw
    .normalize("NFC")
    // C0/C1 controls, DEL, line and paragraph separators, bidi controls, BOM.
    .replace(/./gsu, (ch) => (isUnsafeChar(ch) ? " " : ch))
    .replace(/[/\\:*?"<>|;%]/g, "_")
    .replace(/\.{2,}/g, ".")
    .replace(/\s+/g, " ")
    .trim();
  return (stripLeadingUnderscores ? cleaned.replace(/^[.\s_]+/, "") : cleaned.replace(/^[.\s]+/, "")).replace(
    /[.\s]+$/,
    "",
  );
}

/** A Unicode filename safe for any filesystem: no separators, controls, reserved characters or leading dots. */
export function safeFilename(title: string, kind: Kind): string {
  const ext = EXTENSION[kind];
  let base = sanitizeFilenameBase(title, true);
  if (base.toLowerCase().endsWith(ext)) base = base.slice(0, -ext.length).replace(/[.\s]+$/, "");
  const chars = [...base];
  if (chars.length > 120) base = chars.slice(0, 120).join("").trim();
  return `${base || "download"}${ext}`;
}

/** A Unicode filename safe for any filesystem without appending a fixed kind extension. */
export function safeAttachmentFilename(raw: string): string {
  let clean = sanitizeFilenameBase(raw, false);
  const chars = [...clean];
  if (chars.length > 255)
    clean = chars
      .slice(0, 255)
      .join("")
      .trim()
      .replace(/[.\s]+$/, "");
  return clean || "download";
}

function rfc5987(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** `attachment|inline; filename="<ascii fallback>"; filename*=UTF-8''<percent-encoded>` */
export function contentDisposition(type: "attachment" | "inline", title: string, kind: Kind): string {
  const name = safeFilename(title, kind);
  const ascii = name.replace(/[^\x20-\x7e]/g, "_");
  return `${type}; filename="${ascii}"; filename*=UTF-8''${rfc5987(name)}`;
}

/**
 * `attachment; filename="<ascii fallback>"; filename*=UTF-8''<percent-encoded>` for an arbitrary
 * validated filename (such as a file saved by an HTML page), preserving its own extension and
 * never permitting `inline` or header injection.
 */
export function contentDispositionForFilename(name: string): string {
  const safe = safeAttachmentFilename(name);
  const ascii = safe.replace(/[^\x20-\x7e]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${rfc5987(safe)}`;
}
