// Static-mode sanitiser. A static artifact runs no uploaded script, so it cannot read anything at view
// time; what remains is a URL baked in at authoring time that the viewer's browser would
// fetch, resolve or connect to on render or on hover. This removes every element and
// attribute that makes the browser do so outside CSP's reach (resource hints, refresh,
// base, frames, plugins), strips event handlers, and takes URLs out of links. CSP (see
// csp.ts) covers ordinary subresources such as images and stylesheets.
//
// Parsed with scripting disabled so that <noscript> content is treated as live markup.

import { type DefaultTreeAdapterMap, defaultTreeAdapter, serialize } from "parse5";
import { parseHtml } from "./parse-html.js";

type ChildNode = DefaultTreeAdapterMap["childNode"];
type Template = DefaultTreeAdapterMap["template"];
type Element = DefaultTreeAdapterMap["element"];
type ParentNode = DefaultTreeAdapterMap["parentNode"];

const NS_HTML = "http://www.w3.org/1999/xhtml";
const NS_SVG = "http://www.w3.org/2000/svg";
const NS_MATHML = "http://www.w3.org/1998/Math/MathML";
const NS_XLINK = "http://www.w3.org/1999/xlink";

export interface SanitiseReport {
  scripts: number;
  links: number;
  metaHttpEquiv: number;
  base: number;
  frames: number;
  plugins: number;
  eventHandlers: number;
  pings: number;
  neutralisedLinks: number;
  hrefAnimations: number;
}

export const emptyReport = (): SanitiseReport => ({
  scripts: 0,
  links: 0,
  metaHttpEquiv: 0,
  base: 0,
  frames: 0,
  plugins: 0,
  eventHandlers: 0,
  pings: 0,
  neutralisedLinks: 0,
  hrefAnimations: 0,
});

export function addReports(a: SanitiseReport, b: SanitiseReport): SanitiseReport {
  const out = emptyReport();
  for (const k of Object.keys(out) as (keyof SanitiseReport)[]) out[k] = a[k] + b[k];
  return out;
}

export const removedNothing = (r: SanitiseReport) => Object.values(r).every((v) => v === 0);

export interface SanitiseOptions {
  /** Test-only: leave link hrefs in place (negative control). Default true. */
  neutraliseLinks?: boolean;
  /** Preserve fallback markup in a frame that runs the hash-authorized geometry helper. */
  unwrapNoscript?: boolean;
  /** Make neutralised links keyboard-focusable where the preview helper can activate them. */
  linkActivation?: boolean;
}

const REMOVE: Record<string, keyof SanitiseReport> = {
  script: "scripts",
  link: "links",
  base: "base",
  iframe: "frames",
  frame: "frames",
  frameset: "frames",
  portal: "frames",
  fencedframe: "frames",
  object: "plugins",
  embed: "plugins",
  applet: "plugins",
};

const SVG_ANIMATIONS = new Set(["set", "animate", "animatemotion", "animatetransform", "discard"]);

const localName = (el: Element) => el.tagName.toLowerCase();
const attr = (el: Element, name: string) =>
  el.attrs.find((a) => !a.namespace && a.name.toLowerCase() === name);

function removalCategory(el: Element): keyof SanitiseReport | null {
  const name = localName(el);
  const direct = REMOVE[name];
  if (direct) return direct;
  if (name === "meta") {
    if (el.attrs.some((a) => a.name.toLowerCase() === "http-equiv")) return "metaHttpEquiv";
    const n = attr(el, "name");
    if (n && n.value.trim().toLowerCase() === "referrer") return "metaHttpEquiv";
  }
  // SMIL can write an href onto an element after parsing, with no script.
  if (el.namespaceURI === NS_SVG && SVG_ANIMATIONS.has(name)) {
    const target = attr(el, "attributename");
    if (target && /(^|:)href$/i.test(target.value.trim())) return "hrefAnimations";
  }
  return null;
}

const isFragment = (v: string) => v.trim().startsWith("#");

function isLinkish(el: Element): boolean {
  const name = localName(el);
  if (el.namespaceURI === NS_HTML) return name === "a" || name === "area";
  if (el.namespaceURI === NS_SVG) return name === "a";
  // MathML core lets any element carry href in some engines.
  return el.namespaceURI === NS_MATHML;
}

function cleanAttributes(el: Element, r: SanitiseReport, o: Required<SanitiseOptions>) {
  const kept: Element["attrs"] = [];
  let movedHref: string | null = null;
  const linkish = isLinkish(el);
  for (const a of el.attrs) {
    const n = a.name.toLowerCase();
    if (n.startsWith("on")) {
      r.eventHandlers++;
      continue;
    }
    if (linkish && n === "ping") {
      r.pings++;
      continue;
    }
    const isHref = n === "href" && (!a.namespace || a.namespace === NS_XLINK);
    const isXlinkHref = n === "xlink:href" || (a.namespace === NS_XLINK && n === "href");
    if (o.neutraliseLinks && linkish && (isHref || isXlinkHref) && !isFragment(a.value)) {
      r.neutralisedLinks++;
      movedHref ??= a.value;
      continue;
    }
    kept.push(a);
  }
  if (movedHref !== null) {
    const storedHref = kept.find((a) => !a.namespace && a.name === "data-ah-href");
    if (storedHref) storedHref.value = movedHref;
    else kept.push({ name: "data-ah-href", value: movedHref });
    if (!kept.some((a) => !a.namespace && a.name.toLowerCase() === "title"))
      kept.push({ name: "title", value: movedHref });
    if (o.linkActivation) {
      if (!kept.some((a) => !a.namespace && a.name === "role")) kept.push({ name: "role", value: "link" });
      if (!kept.some((a) => !a.namespace && a.name === "tabindex"))
        kept.push({ name: "tabindex", value: "0" });
    }
  }
  el.attrs = kept;
}

/** One pass over a parsed tree. Iterative so deep documents do not exhaust the stack. */
function sanitiseTree(root: ParentNode, o: Required<SanitiseOptions>): SanitiseReport {
  const r = emptyReport();
  const stack: ParentNode[] = [root];
  while (stack.length > 0) {
    const parent = stack.pop() as ParentNode;
    const kept: ChildNode[] = [];
    const pending = parent.childNodes.toReversed();
    while (pending.length) {
      const child = pending.pop();
      if (!child) break;
      child.parentNode = parent;
      if (!("tagName" in child)) {
        kept.push(child);
        continue;
      }
      const el = child as Element;
      if (o.unwrapNoscript && el.namespaceURI === NS_HTML && localName(el) === "noscript") {
        for (const fallback of el.childNodes.toReversed()) pending.push(fallback);
        continue;
      }
      const cat = removalCategory(el);
      if (cat) {
        r[cat]++;
        continue;
      }
      cleanAttributes(el, r, o);
      kept.push(el);
      stack.push(el);
      if (localName(el) === "template" && el.namespaceURI === NS_HTML) {
        stack.push(defaultTreeAdapter.getTemplateContent(el as Template));
      }
    }
    parent.childNodes = kept;
  }
  return r;
}

export function sanitisePass(
  html: string,
  options: SanitiseOptions = {},
): { html: string; report: SanitiseReport } {
  const o: Required<SanitiseOptions> = {
    neutraliseLinks: options.neutraliseLinks ?? true,
    unwrapNoscript: options.unwrapNoscript ?? false,
    linkActivation: options.linkActivation ?? false,
  };
  const doc = parseHtml(html, { scriptingEnabled: false });
  const report = sanitiseTree(doc, o);
  return { html: serialize(doc), report };
}

export class StaticSanitiseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StaticSanitiseError";
  }
}

export const MAX_SANITISE_PASSES = 4;

export type SanitisePassFn = (html: string) => { html: string; report: SanitiseReport };

/**
 * Sanitise until the output is a fixed point: re-parsing and re-sanitising removes nothing
 * and serialises to the same bytes. A document that does not settle within a bounded number
 * of passes (a parser-differential or mutation trick) is refused with StaticSanitiseError.
 */
export function sanitiseStatic(
  html: string,
  options: SanitiseOptions = {},
  pass: SanitisePassFn = (h) => sanitisePass(h, options),
): { html: string; report: SanitiseReport; passes: number } {
  try {
    let current = pass(html);
    let total = current.report;
    for (let i = 1; i < MAX_SANITISE_PASSES; i++) {
      const next = pass(current.html);
      if (removedNothing(next.report) && next.html === current.html) {
        return { html: current.html, report: total, passes: i + 1 };
      }
      total = addReports(total, next.report);
      current = next;
    }
  } catch (e) {
    if (e instanceof StaticSanitiseError) throw e;
    throw new StaticSanitiseError(`document could not be sanitised: ${(e as Error).message}`);
  }
  throw new StaticSanitiseError(`sanitised output is not stable after ${MAX_SANITISE_PASSES} passes`);
}
