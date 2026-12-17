import type { DefaultTreeAdapterMap } from "parse5";
import { parseHtml } from "./parse-html.js";

/**
 * A srcdoc document inherits the shim's base URL. Make fragment-only hyperlinks point at
 * the srcdoc itself so the browser scrolls instead of navigating to /__shim/...#section.
 * Patch only parsed hyperlink attributes: preserve scripts, text and the rest of the source.
 * Static documents call this after sanitisation; no script or CSP exception is needed.
 */
export function localFragmentLinks(html: string, scriptingEnabled: boolean): string {
  const doc = parseHtml(html, { sourceCodeLocationInfo: true, scriptingEnabled });
  const stack: DefaultTreeAdapterMap["node"][] = [doc];
  const edits: { start: number; end: number; value: string }[] = [];
  while (stack.length) {
    const node = stack.pop();
    if (!node) continue;
    if ("childNodes" in node) {
      for (const child of node.childNodes) stack.push(child);
    }
    if (!("tagName" in node)) continue;
    if ("content" in node) stack.push(node.content);
    const linkish =
      node.tagName === "a" ||
      (node.namespaceURI === "http://www.w3.org/1999/xhtml" && node.tagName === "area") ||
      node.namespaceURI === "http://www.w3.org/1998/Math/MathML";
    if (!linkish) continue;
    for (const attr of node.attrs) {
      if (attr.name !== "href" || !attr.value.trim().startsWith("#")) continue;
      const name = attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name;
      const loc = node.sourceCodeLocation?.attrs?.[name];
      if (!loc) continue;
      const value = `about:srcdoc${attr.value.trim()}`
        .replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;")
        .replace(/</g, "&lt;");
      edits.push({ start: loc.startOffset, end: loc.endOffset, value: `${name}="${value}"` });
    }
  }
  if (!edits.length) return html;
  // Tree order may differ from source order. Formatting-element reconstruction can
  // also give several nodes the same source attribute. Consume each range only once.
  const parts: string[] = [];
  let cursor = 0;
  for (const edit of edits.sort((a, b) => a.start - b.start)) {
    if (edit.start < cursor) continue;
    parts.push(html.slice(cursor, edit.start), edit.value);
    cursor = edit.end;
  }
  parts.push(html.slice(cursor));
  return parts.join("");
}
