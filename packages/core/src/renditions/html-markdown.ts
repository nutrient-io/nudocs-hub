// A local rendition producer: an HTML item's stored bytes as Markdown, made in the hub process.
// No vendor sees the bytes and nothing is metered, so it serves every data class.
//
// It is a small converter, not a browser. It reads the HTML as the author wrote it (the page is
// never run, so text a script would have added is not there) and keeps what an agent reading the
// artifact needs: headings, paragraphs, lists, links, emphasis, code, block quotes and tables as
// GFM tables. It drops what is not visible text: scripts, styles, templates, the document head,
// embedded objects and frames, form controls, SVG and MathML, comments, and any element marked
// hidden (the `hidden` attribute, aria-hidden="true", or an inline display:none or
// visibility:hidden). Link and image targets are kept only for http(s), mailto and relative
// URLs; any other scheme (javascript:, data:, ...) keeps its text and loses the target.
//
// The output is untrusted text written by whoever published the page. It is capped at
// `maxOutputBytes`; a longer rendering is cut at a line and ends with a note that says so.

import { Worker } from "node:worker_threads";
import type {
  RenditionInput,
  RenditionKind,
  RenditionOutput,
  RenditionProducer,
  RenditionSourceKind,
} from "./types.js";

export const HTML_MARKDOWN_PRODUCER = "hub_html_markdown";
/** Bump when the output for the same bytes changes: renditions are then built again, lazily. */
export const HTML_MARKDOWN_PRODUCER_VERSION = "4";
/** Default output cap: 2 MiB of Markdown. */
export const HTML_MARKDOWN_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
/** The parsed tree is at most this deep (parseHtml), which bounds the renderer's recursion. */
const MAX_DEPTH = 200;
/** Frames beyond MAX_DEPTH still track hidden text and matching end tags. */
const MAX_OPEN_TAGS = 8192;
/** Bound CPU and retained input per process, including simultaneous builds of different items. */
const MAX_WORKERS = 2;
const MAX_WAITING = 64;
const QUEUE_WAIT_MS = 60_000;
// The store waits before reading any bytes. Direct produce() callers already have
// their inputs, so bound the total backing storage those queued calls can retain.
const MAX_QUEUED_BYTES = 64 * 1024 * 1024;
let queuedBytes = 0;
let activeWorkers = 0;
const waiting = new Set<() => void>();
/** Quotes and lists nested deeper than this add no further prefix or indent. */
const MAX_NESTING = 10;
/** The widest table written; further cells join the last column. */
const MAX_COLUMNS = 64;
/** The most table cells (padding included) one page writes; the rest of a table is cut. */
const MAX_TABLE_CELLS = 100_000;
/** The longest rowspan honoured. */
const MAX_ROWSPAN = 1000;

export interface HtmlMarkdownOptions {
  maxOutputBytes?: number;
  /** Bounds worker startup and conversion after admission. Defaults to five seconds. */
  timeoutMs?: number;
}

export class HtmlMarkdownProducer implements RenditionProducer {
  readonly producer = HTML_MARKDOWN_PRODUCER;
  readonly producerVersion = HTML_MARKDOWN_PRODUCER_VERSION;
  readonly #maxOutputBytes: number;
  readonly #timeoutMs: number;

  constructor(opts: HtmlMarkdownOptions = {}) {
    const max = opts.maxOutputBytes ?? HTML_MARKDOWN_MAX_OUTPUT_BYTES;
    if (!Number.isSafeInteger(max) || max < 256) {
      throw new TypeError("HtmlMarkdownProducer: maxOutputBytes must be an integer of at least 256");
    }
    this.#maxOutputBytes = max;
    this.#timeoutMs = opts.timeoutMs ?? 5000;
    if (!Number.isInteger(this.#timeoutMs) || this.#timeoutMs < 1 || this.#timeoutMs > 2_147_483_647) {
      throw new TypeError("HtmlMarkdownProducer: invalid timeoutMs");
    }
  }

  supports(itemKind: RenditionSourceKind, kind: RenditionKind): boolean {
    return itemKind === "html" && kind === "markdown";
  }

  async produce(input: RenditionInput): Promise<RenditionOutput> {
    const result = await this.#admit(() => this.#convert(input), input.signal, input.bytes.buffer.byteLength);
    if (!result) throw new Error("HTML conversion busy");
    return result;
  }

  withCapacity<T>(build: (produce: RenditionProducer["produce"]) => Promise<T>, signal?: AbortSignal) {
    return this.#admit(() => build((input) => this.#convert(input)), signal, 0);
  }

  async #admit<T>(
    run: () => Promise<T>,
    signal: AbortSignal | undefined,
    size: number,
  ): Promise<T | undefined> {
    signal?.throwIfAborted();
    if (!(await acquireWorker(signal, size))) return undefined;
    try {
      signal?.throwIfAborted();
      return await run();
    } finally {
      const next = waiting.values().next().value;
      if (next) next();
      else activeWorkers--;
    }
  }

  async #convert(input: RenditionInput): Promise<RenditionOutput> {
    input.signal?.throwIfAborted();
    const deadline = AbortSignal.timeout(this.#timeoutMs);
    const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
    let worker: Worker | undefined;
    try {
      signal.throwIfAborted();
      // Node's built-in type stripping loads this converter in the worker without inheriting
      // the host's loader or test runner. The worker receives only the document and its cap.
      worker = new Worker(new URL("./html-markdown-worker.mjs", import.meta.url), {
        execArgv: ["--experimental-strip-types"],
        env: {},
        resourceLimits: { maxOldGenerationSizeMb: 256 },
        workerData: { bytes: input.bytes, maxOutputBytes: this.#maxOutputBytes },
      });
      const result = await workerResult(worker, signal);
      if (result === null) {
        // The same document will exceed the nesting budget on every attempt. Use the store's
        // longer rejection backoff. Timeout and startup errors are transient instead.
        const { RenditionProducerError } = await import("./types.js");
        throw new RenditionProducerError(this.producer, "rejected", null, "HTML nesting limit exceeded");
      }
      return result;
    } finally {
      // Hold the slot until termination finishes even on timeout or shutdown.
      await worker?.terminate();
    }
  }
}

/** Pass an existing slot directly to the next waiter, or fail promptly when the queue is full. */
async function acquireWorker(signal: AbortSignal | undefined, size: number): Promise<boolean> {
  if (activeWorkers < MAX_WORKERS) {
    activeWorkers++;
    return true;
  }
  if (waiting.size >= MAX_WAITING || queuedBytes + size > MAX_QUEUED_BYTES) return false;
  queuedBytes += size;
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      waiting.delete(ready);
      queuedBytes -= size;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    };
    const ready = () => {
      cleanup();
      resolve(true);
    };
    const cancel = () => {
      cleanup();
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve(false);
    }, QUEUE_WAIT_MS);
    signal?.addEventListener("abort", cancel, { once: true });
    waiting.add(ready);
  });
}

function workerResult(worker: Worker, signal: AbortSignal): Promise<RenditionOutput | null> {
  return new Promise<RenditionOutput | null>((resolve, reject) => {
    const failed = () => reject(new Error("HTML conversion worker failed"));
    const cancel = () => reject(signal.reason);
    worker.once("message", resolve);
    worker.once("error", failed);
    worker.once("exit", () => {
      signal.removeEventListener("abort", cancel);
      failed(); // No effect if the worker already sent its answer.
    });
    signal.addEventListener("abort", cancel, { once: true });
  });
}

export class HtmlNestingLimit extends Error {}

// ---- Parsing ----

interface El {
  tag: string;
  attrs: Map<string, string>;
  children: Node[];
}
type Node = El | string;

const VOID = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "keygen",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);
/** Their content is text up to the matching end tag, never markup. */
const RAW_TEXT = new Set([
  "script",
  "style",
  "textarea",
  "title",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
  "plaintext",
]);
/** Never rendered, with everything inside. */
const DROPPED = new Set([
  "head",
  "script",
  "style",
  "template",
  "title",
  "meta",
  "link",
  "base",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "noembed",
  "noframes",
  "applet",
  "canvas",
  "svg",
  "math",
  "audio",
  "video",
  "picture",
  "map",
  "input",
  "select",
  "textarea",
  "option",
  "datalist",
  "dialog",
  "xmp",
  "plaintext",
]);
/** Start tags a head may hold; any other ends an open head. */
const IN_HEAD = new Set(["head", "title", "meta", "link", "base", "style", "script", "noscript", "template"]);

/** A start tag of one of these closes an open <p>. */
const CLOSES_P = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "details",
  "div",
  "dl",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "ul",
]);

/**
 * Parses leniently, as a browser would for well-formed pages and roughly for others. The tree is
 * at most MAX_DEPTH deep: deeper elements are not nested further (their text joins the deepest
 * kept element), and a dropped or hidden one among them is left out with everything inside, so
 * the renderer's recursion is bounded and no hidden text comes out by being too deep.
 */
export function parseHtml(html: string): El {
  const root: El = { tag: "#root", attrs: new Map(), children: [] };
  // `attach`: where content goes; `skip`: inside a dropped or hidden element beyond MAX_DEPTH;
  // `barrier`: a dropped or hidden element, which an implied end tag (a <div> closing an open <p>,
  // say) never closes, so later content inside it is never moved out of it. A template is a
  // barrier for explicit end tags too, as its content is a fragment of its own in a browser.
  // Index the last open frame for each name. Popping restores the preceding index, so
  // implicit ends and missing end tags never scan an entire ancestor chain.
  const open = new Map<string, number>();
  type Frame = { tag: string; attach: El; skip: boolean; barrier: number; previous: number };
  const stack: Frame[] = [{ tag: "#root", attach: root, skip: false, barrier: 0, previous: 0 }];
  const top = () => stack[stack.length - 1] as Frame;
  const add = (node: Node) => {
    // Visible text ends an open head too (whitespace does not).
    if (typeof node === "string" && /\S/.test(node)) endHeadForContent();
    const f = top();
    if (!f.skip) f.attach.children.push(node);
  };
  /** Ends an open head before body content, unless inside the head's noscript (head fallback). */
  const endHeadForContent = () => {
    if (!open.has("head") || open.has("noscript")) return;
    closeTo(["head"], [], false);
  };
  const closeTo = (tags: readonly string[], stopAt: readonly string[], implied = true) => {
    let index = 0;
    for (const tag of tags) index = Math.max(index, open.get(tag) ?? 0);
    if (!index || (implied && top().barrier > index) || (open.get("template") ?? 0) > index) return;
    for (const tag of stopAt) if ((open.get(tag) ?? 0) > index) return;
    while (stack.length > index) {
      const f = stack.pop() as Frame;
      if (f.previous) open.set(f.tag, f.previous);
      else open.delete(f.tag);
    }
  };
  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      add(cleanText(decodeEntities(html.slice(i))));
      break;
    }
    if (lt > i) add(cleanText(decodeEntities(html.slice(i, lt))));
    i = lt;
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (html[i + 1] === "!" || html[i + 1] === "?") {
      const end = html.indexOf(">", i);
      i = end < 0 ? n : end + 1;
      continue;
    }
    const endTag = /^<\/([a-zA-Z][^\s/>]*)[^>]*>/.exec(html.slice(i, i + 512));
    if (endTag) {
      const tag = (endTag[1] as string).toLowerCase();
      i += endTag[0].length;
      closeTo(
        [tag],
        tag === "li" ? ["ul", "ol"] : tag === "td" || tag === "th" ? ["tr", "table"] : [],
        false,
      );
      continue;
    }
    const start = /^<([a-zA-Z][^\s/>]*)/.exec(html.slice(i, i + 512));
    if (!start) {
      add("<");
      i += 1;
      continue;
    }
    const tag = (start[1] as string).toLowerCase();
    const { attrs, end, selfClosing } = readAttributes(html, i + start[0].length);
    i = end;
    // The head ends at the first start tag that cannot be in it (a body, or body content when
    // </head> and <body> are both omitted), as in a browser: otherwise the body would be dropped
    // with the head.
    if (!IN_HEAD.has(tag)) endHeadForContent();
    if (CLOSES_P.has(tag)) closeTo(["p"], ["button", "table", "li", "td", "th", "blockquote"]);
    if (tag === "li") closeTo(["li"], ["ul", "ol", "table"]);
    if (tag === "dt" || tag === "dd") closeTo(["dt", "dd"], ["dl", "table"]);
    if (tag === "tr") closeTo(["tr"], ["table", "thead", "tbody", "tfoot"]);
    if (tag === "td" || tag === "th") closeTo(["td", "th"], ["tr", "table"]);
    if (tag === "thead" || tag === "tbody" || tag === "tfoot")
      closeTo(["thead", "tbody", "tfoot"], ["table"]);
    const el: El = { tag, attrs, children: [] };
    const parent = top();
    const tooDeep = stack.length >= MAX_DEPTH;
    const skip = parent.skip || (tooDeep && (DROPPED.has(tag) || isHidden(el)));
    // Too deep: the element itself is not kept; its content goes where its parent's goes.
    if (!skip && !tooDeep) parent.attach.children.push(el);
    // A head's noscript is raw text, as in a browser with scripting on: a tag-like fallback in it
    // (a literal <style>) is not parsed. It is dropped with the head.
    const headNoscript = tag === "noscript" && open.has("head");
    if (RAW_TEXT.has(tag) || headNoscript) {
      const close = tag === "plaintext" ? -1 : rawTextEnd(html, tag, i);
      const text = html.slice(i, close < 0 ? n : close);
      // Raw text of a kept element is only ever rendered for textarea and title, which are dropped.
      if (!skip && !tooDeep)
        el.children.push(
          tag === "textarea" || tag === "title" ? cleanText(decodeEntities(text)) : cleanText(text),
        );
      if (close < 0) break;
      const gt = html.indexOf(">", close);
      i = gt < 0 ? n : gt + 1;
      continue;
    }
    if (!VOID.has(tag) && !selfClosing) {
      if (stack.length > MAX_OPEN_TAGS) throw new HtmlNestingLimit("HTML nesting limit exceeded");
      const previous = open.get(tag) ?? 0;
      open.set(tag, stack.length);
      stack.push({
        tag,
        attach: tooDeep ? parent.attach : el,
        skip,
        barrier: DROPPED.has(tag) || isHidden(el) ? stack.length : parent.barrier,
        previous,
      });
    }
  }
  return root;
}

/**
 * Where the raw text of `tag` ends: `</tag` (ASCII case-insensitive, as browsers match it)
 * followed by whitespace, `/`, `>` or the end; or -1. Searched in `html` itself: a lowercased
 * copy is not the same length when it holds characters such as "İ", so its offsets would not
 * be the original's.
 */
function rawTextEnd(html: string, tag: string, from: number): number {
  const after = 2 + tag.length;
  for (let at = html.indexOf("</", from); at >= 0; at = html.indexOf("</", at + 1)) {
    if (asciiLower(html.slice(at + 2, at + after)) !== tag) continue;
    const next = html[at + after];
    if (next === undefined || next === ">" || next === "/" || /\s/.test(next)) return at;
  }
  return -1;
}

/** Lowercases A to Z only, keeping the length (HTML's "ASCII lowercase"). */
const asciiLower = (s: string) => s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));

function readAttributes(
  html: string,
  from: number,
): { attrs: Map<string, string>; end: number; selfClosing: boolean } {
  const attrs = new Map<string, string>();
  let i = from;
  const n = html.length;
  while (i < n) {
    while (i < n && /\s/.test(html[i] as string)) i++;
    if (i >= n) break;
    if (html[i] === ">") return { attrs, end: i + 1, selfClosing: false };
    if (html.startsWith("/>", i)) return { attrs, end: i + 2, selfClosing: true };
    if (html[i] === "/") {
      i++;
      continue;
    }
    const nameMatch = /^[^\s/>=]+/.exec(html.slice(i, i + 256));
    if (!nameMatch) {
      i++;
      continue;
    }
    const name = nameMatch[0].toLowerCase();
    i += nameMatch[0].length;
    while (i < n && /\s/.test(html[i] as string)) i++;
    let value = "";
    if (html[i] === "=") {
      i++;
      while (i < n && /\s/.test(html[i] as string)) i++;
      const q = html[i];
      if (q === '"' || q === "'") {
        const close = html.indexOf(q, i + 1);
        value = html.slice(i + 1, close < 0 ? n : close);
        i = close < 0 ? n : close + 1;
      } else {
        const m = /^[^\s>]*/.exec(html.slice(i)) as RegExpExecArray;
        value = m[0];
        i += m[0].length;
      }
    }
    if (!attrs.has(name)) attrs.set(name, cleanText(decodeEntities(value, true)));
  }
  return { attrs, end: n, selfClosing: false };
}

/**
 * Named character references: HTML 4's full list (Latin-1, symbols, Greek, punctuation) and a
 * few common later ones. A null-prototype object read with Object.hasOwn, so a name such as
 * `constructor` or `toString` is not an entity and stays as written.
 */
const NAMED: Readonly<Record<string, string>> = Object.assign(Object.create(null), {
  nbsp: "\u00a0",
  iexcl: "¡",
  cent: "¢",
  pound: "£",
  curren: "¤",
  yen: "¥",
  brvbar: "¦",
  sect: "§",
  uml: "¨",
  copy: "©",
  ordf: "ª",
  laquo: "«",
  not: "¬",
  shy: "\u00ad",
  reg: "®",
  macr: "¯",
  deg: "°",
  plusmn: "±",
  sup2: "²",
  sup3: "³",
  acute: "´",
  micro: "µ",
  para: "¶",
  middot: "·",
  cedil: "¸",
  sup1: "¹",
  ordm: "º",
  raquo: "»",
  frac14: "¼",
  frac12: "½",
  frac34: "¾",
  iquest: "¿",
  Agrave: "À",
  Aacute: "Á",
  Acirc: "Â",
  Atilde: "Ã",
  Auml: "Ä",
  Aring: "Å",
  AElig: "Æ",
  Ccedil: "Ç",
  Egrave: "È",
  Eacute: "É",
  Ecirc: "Ê",
  Euml: "Ë",
  Igrave: "Ì",
  Iacute: "Í",
  Icirc: "Î",
  Iuml: "Ï",
  ETH: "Ð",
  Ntilde: "Ñ",
  Ograve: "Ò",
  Oacute: "Ó",
  Ocirc: "Ô",
  Otilde: "Õ",
  Ouml: "Ö",
  times: "×",
  Oslash: "Ø",
  Ugrave: "Ù",
  Uacute: "Ú",
  Ucirc: "Û",
  Uuml: "Ü",
  Yacute: "Ý",
  THORN: "Þ",
  szlig: "ß",
  agrave: "à",
  aacute: "á",
  acirc: "â",
  atilde: "ã",
  auml: "ä",
  aring: "å",
  aelig: "æ",
  ccedil: "ç",
  egrave: "è",
  eacute: "é",
  ecirc: "ê",
  euml: "ë",
  igrave: "ì",
  iacute: "í",
  icirc: "î",
  iuml: "ï",
  eth: "ð",
  ntilde: "ñ",
  ograve: "ò",
  oacute: "ó",
  ocirc: "ô",
  otilde: "õ",
  ouml: "ö",
  divide: "÷",
  oslash: "ø",
  ugrave: "ù",
  uacute: "ú",
  ucirc: "û",
  uuml: "ü",
  yacute: "ý",
  thorn: "þ",
  yuml: "ÿ",
  Alpha: "Α",
  Beta: "Β",
  Gamma: "Γ",
  Delta: "Δ",
  Epsilon: "Ε",
  Zeta: "Ζ",
  Eta: "Η",
  Theta: "Θ",
  Iota: "Ι",
  Kappa: "Κ",
  Lambda: "Λ",
  Mu: "Μ",
  Nu: "Ν",
  Xi: "Ξ",
  Omicron: "Ο",
  Pi: "Π",
  Rho: "Ρ",
  Sigma: "Σ",
  Tau: "Τ",
  Upsilon: "Υ",
  Phi: "Φ",
  Chi: "Χ",
  Psi: "Ψ",
  Omega: "Ω",
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  epsilon: "ε",
  zeta: "ζ",
  eta: "η",
  theta: "θ",
  iota: "ι",
  kappa: "κ",
  lambda: "λ",
  mu: "μ",
  nu: "ν",
  xi: "ξ",
  omicron: "ο",
  pi: "π",
  rho: "ρ",
  sigmaf: "ς",
  sigma: "σ",
  tau: "τ",
  upsilon: "υ",
  phi: "φ",
  chi: "χ",
  psi: "ψ",
  omega: "ω",
  amp: "\u0026",
  lt: "\u003c",
  gt: "\u003e",
  quot: '"',
  apos: "'",
  OElig: "Œ",
  oelig: "œ",
  Scaron: "Š",
  scaron: "š",
  Yuml: "Ÿ",
  fnof: "ƒ",
  circ: "ˆ",
  tilde: "˜",
  ensp: "\u2002",
  emsp: "\u2003",
  thinsp: "\u2009",
  zwnj: "\u200c",
  zwj: "\u200d",
  lrm: "\u200e",
  rlm: "\u200f",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  sbquo: "‚",
  ldquo: "“",
  rdquo: "”",
  bdquo: "„",
  dagger: "†",
  Dagger: "‡",
  bull: "•",
  hellip: "…",
  permil: "‰",
  prime: "′",
  Prime: "″",
  lsaquo: "‹",
  rsaquo: "›",
  oline: "‾",
  frasl: "⁄",
  euro: "€",
  trade: "™",
  larr: "←",
  uarr: "↑",
  rarr: "→",
  darr: "↓",
  harr: "↔",
  rArr: "⇒",
  lArr: "⇐",
  hArr: "⇔",
  forall: "∀",
  part: "∂",
  exist: "∃",
  empty: "∅",
  nabla: "∇",
  isin: "∈",
  notin: "∉",
  ni: "∋",
  prod: "∏",
  sum: "∑",
  minus: "−",
  lowast: "∗",
  radic: "√",
  prop: "∝",
  infin: "∞",
  ang: "∠",
  and: "∧",
  or: "∨",
  cap: "∩",
  cup: "∪",
  int: "∫",
  there4: "∴",
  sim: "∼",
  cong: "≅",
  asymp: "≈",
  ne: "≠",
  equiv: "≡",
  le: "≤",
  ge: "≥",
  sub: "⊂",
  sup: "⊃",
  nsub: "⊄",
  sube: "⊆",
  supe: "⊇",
  oplus: "⊕",
  otimes: "⊗",
  perp: "⊥",
  sdot: "⋅",
  loz: "◊",
  spades: "♠",
  clubs: "♣",
  hearts: "♥",
  diams: "♦",
  check: "✓",
});

/**
 * Decodes character references. A named one needs its semicolon, except HTML's legacy names
 * (Latin-1 and the four markup characters), which a browser also reads without it in text; in an
 * attribute, as in a browser, one without a semicolon followed by `=` or a letter or digit is
 * left as written (so `?a=1&copy=2` keeps its parameter). A reference to a control character
 * (other than tab and newline) decodes to nothing.
 */
/** Names a browser decodes without their semicolon: HTML's legacy list (Latin-1 and markup). */
const LEGACY = new Set([
  "amp",
  "lt",
  "gt",
  "quot",
  "AMP",
  "LT",
  "GT",
  "QUOT",
  ...Object.keys(NAMED).filter((k) => {
    const c = (NAMED[k] as string).codePointAt(0) ?? 0;
    return c >= 0xa0 && c <= 0xff;
  }),
]);

export function decodeEntities(s: string, inAttribute = false): string {
  if (!s.includes("&")) return s;
  return s.replace(
    /&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]{1,31})(;?)/g,
    (m, body: string, semi: string, at: number) => {
      if (body[0] === "#") {
        const cp =
          body[1] === "x" || body[1] === "X" ? Number.parseInt(body.slice(2), 16) : Number(body.slice(1));
        if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "\ufffd";
        if ((cp < 0x20 && cp !== 0x09 && cp !== 0x0a) || (cp >= 0x7f && cp <= 0x9f)) return "";
        return String.fromCodePoint(cp);
      }
      if (!Object.hasOwn(NAMED, body)) return m;
      if (semi === ";") return NAMED[body] as string;
      if (!LEGACY.has(body)) return m;
      if (inAttribute && /[=A-Za-z0-9]/.test(s[at + m.length] ?? "")) return m;
      return NAMED[body] as string;
    },
  );
}

function isHidden(el: El): boolean {
  if (el.attrs.has("hidden")) return true;
  if ((el.attrs.get("aria-hidden") ?? "").trim().toLowerCase() === "true") return true;
  if (el.tag === "input" && (el.attrs.get("type") ?? "").toLowerCase() === "hidden") return true;
  const style = (el.attrs.get("style") ?? "").toLowerCase().replace(/\s+/g, "");
  return (
    /(^|;)display:none(!important)?(;|$)/.test(style) ||
    /(^|;)visibility:hidden(!important)?(;|$)/.test(style)
  );
}

// ---- Rendering ----

const HEADINGS: Record<string, number> = { h1: 1, h2: 2, h3: 3, h4: 4, h5: 5, h6: 6 };
const BLOCKS = new Set([
  ...CLOSES_P,
  "body",
  "html",
  "li",
  "dt",
  "dd",
  "summary",
  "center",
  "caption",
  "tr",
  "td",
  "th",
  "thead",
  "tbody",
  "tfoot",
  "noscript",
  "legend",
  "hgroup",
  "search",
]);

// Per conversion (rendering is synchronous, so one conversion runs at a time): how deeply quotes
// and lists are nested where the renderer is, and how many table cells are left to write.
let nesting = 0;
let cellsLeft = MAX_TABLE_CELLS;
/** Set when a table was cut at the cell budget: the producer then says its output was cut. */
let tableCut = false;

/** The Markdown for a page. Exported for tests. */
export function htmlToMarkdown(html: string): string {
  return convertHtml(html).markdown;
}

/**
 * The Markdown, and whether the table cell budget left rows out. Line endings are normalised and
 * control characters removed from the source first, so every check (link schemes, code fences,
 * escaping) sees the text that is written.
 */
export function convertHtml(html: string): { markdown: string; tableCut: boolean } {
  // Line endings normalised first; control characters are removed from text and attribute
  // values as they are parsed (cleanText), never from the markup, where a form feed separates a
  // tag name from its attributes.
  const root = parseHtml(html.replace(/\r\n?/g, "\n"));
  tableCut = false;
  nesting = 0;
  cellsLeft = MAX_TABLE_CELLS;
  // No control characters but newline and tab: the Markdown is read in terminals and editors.
  // And once more on the output: character references can make controls too (decodeEntities
  // turns those into nothing, so this is a guard).
  const out = stripControls(blocksOf(root.children, 0).join("\n\n")).trim();
  return { markdown: out === "" ? "" : `${out}\n`, tableCut };
}

/**
 * Text or an attribute value as written to Markdown: a form feed (HTML whitespace) becomes a
 * space, other control characters are removed. Applied as the source is parsed, so every later
 * check (link schemes, escaping, code fences) sees the text that is written.
 */
function cleanText(s: string): string {
  return stripControls(s.includes("\f") ? s.replaceAll("\f", " ") : s);
}

/** C0 controls except tab and newline, DEL and C1 controls removed; CR is dropped too. */
function stripControls(s: string): string {
  let out = "";
  let from = 0;
  for (let k = 0; k < s.length; k++) {
    const c = s.charCodeAt(k);
    if ((c < 0x20 && c !== 0x09 && c !== 0x0a) || (c >= 0x7f && c <= 0x9f)) {
      out += s.slice(from, k);
      from = k + 1;
    }
  }
  return from === 0 ? s : out + s.slice(from);
}

/** Runs `f` one quote or list level deeper; says whether this level still gets its prefix. */
function nested<T>(f: (prefixed: boolean) => T): T {
  const prefixed = nesting < MAX_NESTING;
  nesting++;
  try {
    return f(prefixed);
  } finally {
    nesting--;
  }
}

/** Renders a run of nodes as blocks: inline content in between becomes paragraphs. */
function blocksOf(nodes: readonly Node[], depth: number): string[] {
  const blocks: string[] = [];
  let inline: Node[] = [];
  const flush = () => {
    const text = inlineOf(inline, depth).trim();
    if (text)
      blocks.push(text.replace(/[ \t\n]+/g, (run) => (run.includes("\n") ? run.replace(/[ \t]/g, "") : run)));
    inline = [];
  };
  for (const node of nodes) {
    if (typeof node === "string" || !isBlock(node)) {
      inline.push(node);
      continue;
    }
    flush();
    // One at a time: a long flat document has more blocks than a call can take as arguments.
    for (const b of blockOf(node, depth)) blocks.push(b);
  }
  flush();
  return blocks.filter((b) => b.trim() !== "");
}

function isBlock(el: El): boolean {
  return BLOCKS.has(el.tag) || el.tag === "#root" || el.tag in HEADINGS;
}

function blockOf(el: El, depth: number): string[] {
  if (DROPPED.has(el.tag) || isHidden(el)) return [];
  const d = depth + 1;
  const level = HEADINGS[el.tag];
  if (level !== undefined) {
    const t = inlineOf(el.children, d).replace(/\s+/g, " ").trim();
    return t ? [`${"#".repeat(level)} ${t}`] : [];
  }
  switch (el.tag) {
    case "hr":
      return ["---"];
    case "pre":
      return [fenced(el)];
    case "blockquote":
      return nested((prefixed) => {
        const inner = blocksOf(el.children, d).join("\n\n");
        if (!inner) return [];
        if (!prefixed) return [inner];
        return [
          inner
            .split("\n")
            .map((l) => (l ? `> ${l}` : ">"))
            .join("\n"),
        ];
      });
    case "ul":
    case "ol":
      return nested((prefixed) => listOf(el, d, prefixed));
    case "table":
      return [tableOf(el, d)];
    case "dt": {
      const t = inlineOf(el.children, d).replace(/\s+/g, " ").trim();
      return t ? [`**${t}**`] : [];
    }
    default:
      return blocksOf(el.children, d);
  }
}

function listOf(el: El, depth: number, indented: boolean): string[] {
  const ordered = el.tag === "ol";
  let n = ordered ? Number.parseInt(el.attrs.get("start") ?? "1", 10) : 1;
  if (!Number.isSafeInteger(n)) n = 1;
  const lines: string[] = [];
  const items: Node[][] = [];
  let loose: Node[] = [];
  for (const c of el.children) {
    if (typeof c !== "string" && c.tag === "li") {
      if (loose.some((x) => typeof x !== "string" || x.trim())) items.push(loose);
      loose = [];
      if (!isHidden(c)) items.push(c.children);
    } else loose.push(c);
  }
  if (loose.some((x) => typeof x !== "string" || x.trim())) items.push(loose);
  for (const children of items) {
    const marker = ordered ? `${n++}.` : "-";
    const pad = indented ? " ".repeat(marker.length + 1) : "";
    // A nested list follows its item's text directly, so the item stays tight.
    const body = blocksOf(children, depth).reduce(
      (acc, b) => (acc === "" ? b : `${acc}${/^(?:-|\d+\.) /.test(b) ? "\n" : "\n\n"}${b}`),
      "",
    );
    const bodyLines = (body || "").split("\n");
    lines.push(`${marker} ${bodyLines[0] ?? ""}`.trimEnd());
    for (const l of bodyLines.slice(1)) lines.push(l ? `${pad}${l}` : "");
  }
  return lines.length ? [lines.join("\n")] : [];
}

function tableOf(el: El, depth: number): string {
  const rows: { cells: string[]; header: boolean }[] = [];
  // Rows still covered by a cell above, per column (rowspan), so later cells keep their column.
  const covered: number[] = [];
  const spanOf = (cell: El, name: string, max: number) =>
    Math.min(Math.max(Number.parseInt(cell.attrs.get(name) ?? "1", 10) || 1, 1), max);
  const visit = (node: El) => {
    for (const c of node.children) {
      if (typeof c === "string" || DROPPED.has(c.tag) || isHidden(c)) continue;
      if (c.tag === "tr") {
        const cells: string[] = [];
        let header = true;
        let col = 0;
        const skipCovered = () => {
          while (col < MAX_COLUMNS && (covered[col] ?? 0) > 0) {
            covered[col] = (covered[col] ?? 0) - 1;
            cells.push("");
            col++;
          }
        };
        for (const cell of c.children) {
          if (typeof cell === "string" || (cell.tag !== "td" && cell.tag !== "th") || isHidden(cell))
            continue;
          if (cell.tag === "td") header = false;
          const text = blocksOf(cell.children.map(flattenTables), depth)
            .join(" ")
            .replace(/\s+/g, (run) => (run.includes("\n") ? " " : run))
            // Text has already been Markdown-escaped. A table separator needs an odd
            // number of preceding slashes, including when the cell joins several runs.
            .replace(/\\+\|?|\|/g, (run) => (run.endsWith("|") && run.length % 2 ? `\\${run}` : run))
            .trim();
          skipCovered();
          if (col >= MAX_COLUMNS) {
            if (text) cells[MAX_COLUMNS - 1] = `${cells[MAX_COLUMNS - 1] ?? ""} ${text}`.trim();
            continue;
          }
          const rowspan = spanOf(cell, "rowspan", MAX_ROWSPAN);
          const colspan = spanOf(cell, "colspan", MAX_COLUMNS);
          for (let k = 0; k < colspan && col < MAX_COLUMNS; k++) {
            cells.push(k === 0 ? text : "");
            covered[col] = rowspan - 1;
            col++;
          }
        }
        skipCovered();
        // Columns past this row's last cell that a cell above still covers.
        for (let k = col; k < covered.length; k++)
          if ((covered[k] ?? 0) > 0) covered[k] = (covered[k] ?? 0) - 1;
        if (cells.length) rows.push({ cells, header });
      } else if (c.tag === "thead" || c.tag === "tbody" || c.tag === "tfoot") visit(c);
    }
  };
  visit(el);
  const caption = el.children.find(
    (c): c is El => typeof c !== "string" && c.tag === "caption" && !isHidden(c),
  );
  const captionText = caption ? inlineOf(caption.children, depth).replace(/\s+/g, " ").trim() : "";
  if (rows.length === 0) return captionText;
  let width = 1;
  for (const r of rows) if (r.cells.length > width) width = r.cells.length;
  const line = (cells: string[]) =>
    `| ${Array.from({ length: width }, (_, k) => cells[k] ?? "").join(" | ")} |`;
  const first = rows[0] as { cells: string[]; header: boolean };
  const out: string[] = [];
  const body = first.header ? rows.slice(1) : rows;
  out.push(line(first.header ? first.cells : []));
  out.push(`|${" --- |".repeat(width)}`);
  cellsLeft -= 2 * width;
  for (const r of body) {
    if (cellsLeft < width) {
      out.push(line(["[The rest of this table is not shown: the page has too many table cells.]"]));
      tableCut = true;
      break;
    }
    cellsLeft -= width;
    out.push(line(r.cells));
  }
  return (captionText ? `${captionText}\n\n` : "") + out.join("\n");
}

/** A table inside a table cell: its cells' text, one after another (GFM cannot nest tables). */
function flattenTables(node: Node): Node {
  if (typeof node === "string") return node;
  // The node itself first: a hidden or dropped nested table is left out, not flattened to text.
  if (DROPPED.has(node.tag) || isHidden(node)) return "";
  if (
    node.tag === "code" ||
    node.tag === "kbd" ||
    node.tag === "samp" ||
    node.tag === "tt" ||
    node.tag === "pre"
  ) {
    // Some readers split table cells before parsing backticks. A final escaping
    // slash would consume a literal slash in the code. Use ordinary text just for
    // the ambiguous span or block so escapeText preserves each literal slash.
    const code = { ...node, children: node.children.map(flattenTables) };
    const literal = rawTextOf(code);
    let odd = false;
    for (const ch of literal) {
      if (ch === "|" && odd) return literal;
      odd = ch === "\\" && !odd;
    }
    return code;
  }
  if (node.tag === "table") {
    const cells: string[] = [];
    const visit = (n: El) => {
      for (const c of n.children) {
        if (typeof c === "string" || DROPPED.has(c.tag) || isHidden(c)) continue;
        if (c.tag === "td" || c.tag === "th") {
          const t = collapse(rawTextOf(c)).trim();
          if (t) cells.push(t);
        } else visit(c);
      }
    };
    visit(node);
    return ` ${cells.join(" ")} `;
  }
  return { ...node, children: node.children.map(flattenTables) };
}

function fenced(pre: El): string {
  const code = pre.children.find((c): c is El => typeof c !== "string" && c.tag === "code");
  const cls = code?.attrs.get("class") ?? pre.attrs.get("class") ?? "";
  const lang = /(?:^|\s)lang(?:uage)?-([A-Za-z0-9_+-]{1,30})/.exec(cls)?.[1] ?? "";
  const text = rawTextOf(pre).replace(/^\n/, "").trimEnd();
  const fence = "`".repeat(Math.max(2, longestBacktickRun(text)) + 1);
  return `${fence}${lang}\n${text}\n${fence}`;
}

/** Inline Markdown for a run of nodes. Line breaks only from <br>. */
function inlineOf(nodes: readonly Node[], depth: number): string {
  let out = "";
  for (const node of nodes) {
    if (typeof node === "string") {
      out += escapeText(collapse(node));
      continue;
    }
    if (DROPPED.has(node.tag) || isHidden(node)) continue;
    const d = depth + 1;
    switch (node.tag) {
      case "br":
        out += "\n";
        break;
      case "wbr":
        break;
      case "img": {
        const alt = collapse(node.attrs.get("alt") ?? "").trim();
        const src = safeUrl(node.attrs.get("src") ?? "");
        if (alt && src) out += `![${escapeText(alt)}](${src})`;
        else if (alt) out += escapeText(alt);
        break;
      }
      case "a": {
        const text = inlineOf(node.children, d);
        const href = safeUrl(node.attrs.get("href") ?? "");
        out += href && text.trim() ? `[${text.trim()}](${href})` : text;
        break;
      }
      case "code":
      case "kbd":
      case "samp":
      case "tt": {
        const t = collapse(rawTextOf(node));
        if (!t.trim()) break;
        const fence = "`".repeat(longestBacktickRun(t) + 1);
        const pad = t.startsWith("`") || t.endsWith("`") ? " " : "";
        out += `${fence}${pad}${t}${pad}${fence}`;
        break;
      }
      case "strong":
      case "b":
        out += wrap(inlineOf(node.children, d), "**");
        break;
      case "em":
      case "i":
      case "cite":
      case "var":
        out += wrap(inlineOf(node.children, d), "*");
        break;
      case "del":
      case "s":
      case "strike":
        out += wrap(inlineOf(node.children, d), "~~");
        break;
      default:
        if (isBlock(node)) out += ` ${blocksOf([node], d).join(" ")} `;
        else out += inlineOf(node.children, d);
    }
  }
  return out;
}

function wrap(text: string, mark: string): string {
  const t = text.trim();
  if (!t) return text;
  const lead = text.startsWith(" ") ? " " : "";
  const trail = text.endsWith(" ") ? " " : "";
  return `${lead}${mark}${t}${mark}${trail}`;
}

/** Text content as written (for code), with dropped and hidden children left out. */
function rawTextOf(el: El): string {
  let out = "";
  for (const c of el.children) {
    if (typeof c === "string") out += c;
    else if (c.tag === "br") out += "\n";
    else if (!DROPPED.has(c.tag) && !isHidden(c)) out += rawTextOf(c);
  }
  return out;
}

/** The longest run of backticks in `s`, in one pass. */
function longestBacktickRun(s: string): number {
  let longest = 0;
  let run = 0;
  for (let k = 0; k < s.length; k++) {
    if (s.charCodeAt(k) === 96) {
      run++;
      if (run > longest) longest = run;
    } else run = 0;
  }
  return longest;
}

/** An ampersand Markdown would read as the start of an entity or character reference. */
const ENTITY_LIKE = /&(?=#[0-9]{1,7};|#[xX][0-9a-fA-F]{1,6};|[a-zA-Z][a-zA-Z0-9]{1,31};)/g;

const collapse = (s: string) => s.replace(/[\s\u00a0]+/g, " ");

/** Escapes what would otherwise be read as Markdown structure or inline HTML. */
function escapeText(s: string): string {
  return s
    .replace(/[\\`*_[\]<>]/g, (c) => `\\${c}`)
    .replace(ENTITY_LIKE, "\\&")
    .replace(/(^|\n)(\s*)([#>+-]|\d+[.)])(?=\s|$)/g, "$1$2\\$3");
}

/** http(s), mailto and relative URLs, with characters that would end the link escaped; else null. */
function safeUrl(raw: string): string | null {
  // Browsers ignore ASCII whitespace and control characters inside a URL's scheme.
  const url = Array.from(raw)
    .filter((c) => c.charCodeAt(0) > 0x1f && c.charCodeAt(0) !== 0x7f)
    .join("")
    .trim();
  if (!url) return null;
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url)?.[1]?.toLowerCase();
  if (scheme !== undefined && scheme !== "http" && scheme !== "https" && scheme !== "mailto") return null;
  if (url.length > 2048) return null;
  // Then an ampersand Markdown would decode is escaped, so the target read is the one checked.
  return url.replace(/[\s()<>\\]/g, (c) => encodeURIComponent(c)).replace(ENTITY_LIKE, "\\&");
}

/** Cuts at the last line break that fits, then appends a note. Never splits a character. */
export function capUtf8(text: string, maxBytes: number): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  const note = `\n\n[The rest of this page is not shown: its Markdown is longer than ${maxBytes} bytes.]\n`;
  const budget = maxBytes - new TextEncoder().encode(note).byteLength;
  let cut = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, Math.max(0, budget)));
  // A cut inside a character decodes to U+FFFD at the end: drop it.
  cut = cut.replace(/\ufffd$/, "");
  const nl = cut.lastIndexOf("\n");
  if (nl > budget / 2) cut = cut.slice(0, nl);
  return `${cut.trimEnd()}${note}`;
}
