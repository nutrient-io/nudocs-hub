import { type DefaultTreeAdapterMap, parse } from "parse5";

/**
 * A srcdoc document inherits the shim's base URL. Make fragment-only hyperlinks point at
 * the srcdoc itself so the browser scrolls instead of navigating to /__shim/...#section.
 * Patch only parsed hyperlink attributes: preserve scripts, text and the rest of the source.
 * Static documents call this after sanitisation; no script or CSP exception is needed.
 */
export function localFragmentLinks(html: string, scriptingEnabled: boolean): string {
  const doc = parse(html, { sourceCodeLocationInfo: true, scriptingEnabled });
  const stack: DefaultTreeAdapterMap["node"][] = [doc];
  const edits: { start: number; end: number; value: string }[] = [];
  while (stack.length) {
    const node = stack.pop();
    if (!node) continue;
    if ("childNodes" in node) stack.push(...node.childNodes);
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
  // Source offsets stay valid when replacements are applied from the end of the document.
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    html = html.slice(0, edit.start) + edit.value + html.slice(edit.end);
  }
  return html;
}
