import { type DefaultTreeAdapterMap, defaultTreeAdapter, parse } from "parse5";

// Limit the parser's own open-element stack, including implied html and body elements.
// Checking only the finished tree would allow costly ancestor scans before we refuse it.
const MAX_OPEN_ELEMENTS = 1024;

export class HtmlNestingLimit extends Error {
  constructor() {
    super("HTML nesting limit exceeded");
  }
}

export function parseHtml(
  html: string,
  options: { scriptingEnabled: boolean; sourceCodeLocationInfo?: boolean },
): DefaultTreeAdapterMap["document"] {
  let depth = 0;
  return parse(html, {
    ...options,
    treeAdapter: {
      ...defaultTreeAdapter,
      onItemPush() {
        if (++depth > MAX_OPEN_ELEMENTS) throw new HtmlNestingLimit();
      },
      onItemPop() {
        depth--;
      },
    },
  });
}
