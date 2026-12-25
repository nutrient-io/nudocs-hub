import { createHash } from "node:crypto";
import { COMMENT_CHANNEL, LINK_ACTIVATION_PREFIX, MAX_COMMENT_EVENT_CHARS } from "./comment-protocol.js";

/** Blank space added after an artifact's last line: the dock's 56px offset + 58px height + 16px. */
export const DOCK_END_SPACE_PX = 130;

// Runs in the opaque artifact document. The static renderer inserts this exact script after
// sanitisation and authorizes it by hash. The frame receives layout coordinates only.
export const COMMENT_PAGE_SCRIPT = String.raw`(() => {
  "use strict";
  const channel = "${COMMENT_CHANNEL}";
  const { port1, port2 } = new MessageChannel();
  const post = port1.postMessage.bind(port1);
  const encode = JSON.stringify;
  const decode = JSON.parse;
  const send = (message) => post(encode(message));
  // Capture native methods before artifact scripts run. The same private port carries link
  // activations, but geometry messages always go through JSON.stringify.
  const eventPath = Function.prototype.call.bind(Event.prototype.composedPath);
  const preventDefault = Function.prototype.call.bind(Event.prototype.preventDefault);
  const getAttribute = Function.prototype.call.bind(Element.prototype.getAttribute);
  const getAttributeNS = Function.prototype.call.bind(Element.prototype.getAttributeNS);
  const isLink = Function.prototype.call.bind(Element.prototype.matches);
  const trim = Function.prototype.call.bind(String.prototype.trim);
  const startsWith = Function.prototype.call.bind(String.prototype.startsWith);
  const hypot = Math.hypot;
  const linkPrefix = ${JSON.stringify(LINK_ACTIVATION_PREFIX)};
  const clamp = (n) => Math.round(Math.max(0, Math.min(1, n)) * 10000) / 10000;
  // Room after the page's last line while the app's floating dock is at the bottom (56px off
  // the floor, 58px tall), so it never covers it. On until the app says where the dock is.
  // Left out of the canvas, so saved page anchors do not move.
  const endSheet = (() => {
    const css = "html::after{content:'';display:block;height:${DOCK_END_SPACE_PX}px}";
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      return {
        add: () => { document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]; },
        remove: () => { document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet); },
      };
    } catch {
      const style = document.createElement("style");
      style.textContent = css;
      return {
        add: () => (document.head || document.documentElement).appendChild(style),
        remove: () => style.remove(),
      };
    }
  })();
  let endSpace = 0;
  function setEndSpace(on) {
    if (on === (endSpace > 0)) return;
    if (on) endSheet.add();
    else endSheet.remove();
    endSpace = on ? ${DOCK_END_SPACE_PX} : 0;
  }
  setEndSpace(true);
  const canvas = () => {
    const root = document.scrollingElement || document.documentElement;
    return {
      left: -root.scrollLeft, top: -root.scrollTop,
      width: Math.max(root.scrollWidth, innerWidth), height: Math.max(root.scrollHeight - endSpace, innerHeight),
    };
  };
  function anchorAt(element, x, y) {
    const path = [];
    for (let node = element; node && node !== document.body; node = node.parentElement) {
      const rect = node.getBoundingClientRect();
      const parentElement = node.parentElement;
      if (!parentElement || node === document.documentElement) break;
      if (rect.width <= 0 || rect.height <= 0) continue;
      const tag = node.localName;
      if (!/^[a-z][\w.-]{0,63}$/i.test(tag)) continue;
      let id;
      let ancestor = node;
      path.length = 0;
      while (ancestor && ancestor !== document.body) {
        const name = ancestor.id;
        if (/^[\w:.-]{1,128}$/.test(name) && document.getElementById(name) === ancestor) {
          id = name;
          break;
        }
        const siblings = ancestor.parentElement?.children;
        const index = siblings ? Array.prototype.indexOf.call(siblings, ancestor) : -1;
        if (index < 0 || index > 65535 || path.length === 64) break;
        path.push(index);
        ancestor = ancestor.parentElement;
      }
      if (id || ancestor === document.body) {
        return { kind: "html", path: path.reverse(), ...(id ? { id } : {}), tag,
          x: clamp((x - rect.left) / rect.width), y: clamp((y - rect.top) / rect.height) };
      }
    }
    const rect = canvas();
    return { kind: "html", path: [], x: clamp((x - rect.left) / rect.width), y: clamp((y - rect.top) / rect.height) };
  }
  function elementFor(anchor) {
    let node = anchor.id ? document.getElementById(anchor.id) : document.body;
    for (const index of anchor.path) node = node?.children[index];
    return node?.localName === anchor.tag ? node : null;
  }
  function pointFor(anchor, element) {
    const rect = anchor.tag ? element?.getBoundingClientRect() : canvas();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    return { x: rect.left + rect.width * anchor.x, y: rect.top + rect.height * anchor.y, rect };
  }
  const round = (n) => Math.round(n * 10) / 10;
  function viewportBounds(rect) {
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const width = round(Math.min(innerWidth, rect.right) - left);
    const height = round(Math.min(innerHeight, rect.bottom) - top);
    if (width > 0 && height > 0) return { left: round(left), top: round(top), width, height };
  }

  // ---- Passages (text anchors) ----
  // A scope's text, flattened: whitespace runs become one space, script-like elements are left
  // out. The same flattening makes an anchor's exact/prefix/suffix and finds it again.
  const MAX_EXACT = 1000;
  const CONTEXT = 32;
  const SKIPPED = /^(script|style|noscript|template|textarea|select)$/i;
  const squash = (text) => text.replace(/\s+/g, " ");
  function flatten(root, passages = false) {
    const nodes = [];
    const nodeOf = [];
    const offsetOf = [];
    let text = "";
    let space = false;
    let block = null;
    let boundary = false;
    // A hidden subtree cannot anchor a carried thread. Keep offscreen passages
    // eligible for scrolling, and never join text across a break or omitted run.
    function hidden(el) {
      const style = getComputedStyle(el);
      return el.hasAttribute("hidden") || style.display === "none" ||
        style.visibility === "hidden" || style.visibility === "collapse" ||
        style.contentVisibility === "hidden" || style.opacity === "0";
    }
    if (passages && hidden(root)) return null;
    const mask = passages ? NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT : NodeFilter.SHOW_TEXT;
    const walker = document.createTreeWalker(root, mask, {
      acceptNode(node) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          if (node.localName === "br" || SKIPPED.test(node.localName) || hidden(node)) {
            boundary = true;
            return NodeFilter.FILTER_REJECT;
          }
          return NodeFilter.FILTER_SKIP;
        }
        if (passages) return NodeFilter.FILTER_ACCEPT;
        for (let el = node.parentElement; el && el !== root.parentElement; el = el.parentElement) {
          if (SKIPPED.test(el.localName)) return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const value = node.data;
      const n = nodes.push(node) - 1;
      if (passages) {
        // Keep adjacent paragraphs apart even in minified HTML. A join across two blocks
        // must not recreate a phrase that was deleted. Newlines in actual text squash to spaces.
        const next = node.parentElement?.closest("address,article,aside,blockquote,dd,div,dt,figcaption,footer,h1,h2,h3,h4,h5,h6,header,li,main,nav,p,pre,section,td,th") || root;
        if (block && (boundary || block !== next)) {
          text += "\n";
          nodeOf.push(n);
          offsetOf.push(0);
          space = false;
        }
        boundary = false;
        block = next;
      }
      for (let i = 0; i < value.length; i++) {
        if (passages && text.length >= ${MAX_COMMENT_EVENT_CHARS}) return null;
        const blank = /\s/.test(value[i]);
        if (blank && space) continue;
        text += blank ? " " : value[i];
        nodeOf.push(n);
        offsetOf.push(i);
        space = blank;
      }
    }
    return { text, nodes, nodeOf, offsetOf };
  }
  // The first flat index whose character's start (after = false) or end (after = true) lies
  // inside or after the range's start or end: a binary search, since flat order is document order.
  function flatIndex(flat, test) {
    let lo = 0;
    let hi = flat.text.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (test(flat.nodes[flat.nodeOf[mid]], flat.offsetOf[mid])) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }
  function quoteOf(range, scope) {
    const flat = flatten(scope);
    const inside = (node, offset) => {
      try {
        return range.comparePoint(node, offset);
      } catch {
        return -1;
      }
    };
    let start = flatIndex(flat, (node, offset) => inside(node, offset) >= 0);
    let end = flatIndex(flat, (node, offset) => inside(node, offset + 1) > 0);
    while (start < end && flat.text[start] === " ") start++;
    while (end > start && flat.text[end - 1] === " ") end--;
    if (end - start > MAX_EXACT) {
      end = start + MAX_EXACT;
      const last = flat.text.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end--;
    }
    if (end <= start) return null;
    const exact = flat.text.slice(start, end);
    if (exact.length < 2) return null;
    const prefix = flat.text.slice(Math.max(0, start - CONTEXT), start);
    const suffix = flat.text.slice(end, end + CONTEXT);
    return { exact, ...(prefix ? { prefix } : {}), ...(suffix ? { suffix } : {}) };
  }
  // The best occurrence of quote.exact in scope: most matching context characters on both sides.
  function findQuote(quote, scope) {
    const flat = flatten(scope);
    const exact = squash(quote.exact).trim();
    if (!exact) return null;
    const prefix = squash(quote.prefix || "");
    const suffix = squash(quote.suffix || "");
    let best = -1;
    let bestScore = -1;
    for (let at = flat.text.indexOf(exact), seen = 0; at !== -1 && seen < 1000; at = flat.text.indexOf(exact, at + 1), seen++) {
      let score = 0;
      while (score < prefix.length && flat.text[at - 1 - score] === prefix[prefix.length - 1 - score]) score++;
      let after = 0;
      while (after < suffix.length && flat.text[at + exact.length + after] === suffix[after]) after++;
      if (score + after > bestScore) {
        best = at;
        bestScore = score + after;
      }
    }
    if (best < 0) return null;
    return rangeAt(flat, best, best + exact.length);
  }
  function rangeAt(flat, best, end) {
    const last = end - 1;
    const range = document.createRange();
    range.setStart(flat.nodes[flat.nodeOf[best]], flat.offsetOf[best]);
    range.setEnd(flat.nodes[flat.nodeOf[last]], flat.offsetOf[last] + 1);
    return range;
  }
  function rangeFor(anchor) {
    if (!anchor.text || !document.body) return null;
    const scope = anchor.kind === "html" && anchor.tag ? elementFor(anchor) : null;
    return (scope && findQuote(anchor.text, scope)) || findQuote(anchor.text, document.body);
  }
  // The passage's block: its nearest ancestor that is not laid out inline.
  function blockOf(range) {
    let el = range.startContainer.parentElement;
    while (el && el !== document.body && getComputedStyle(el).display.startsWith("inline")) el = el.parentElement;
    return el || document.body;
  }
  const highlights = typeof Highlight === "function" && typeof CSS !== "undefined" && CSS.highlights;
  let highlightStyle = false;
  function paint(ranges, active) {
    if (!highlights) return;
    const list = ranges.filter(Boolean);
    if (!list.length) {
      highlights.delete("ah-comment");
      highlights.delete("ah-comment-active");
      return;
    }
    if (!highlightStyle) {
      highlightStyle = true;
      const css = "::highlight(ah-comment){background-color:rgba(242,95,69,.18)}" +
        "::highlight(ah-comment-active){background-color:rgba(242,95,69,.38)}";
      try {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(css);
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
      } catch {
        const style = document.createElement("style");
        style.textContent = css;
        document.head?.appendChild(style);
      }
    }
    const current = ranges[active];
    highlights.set("ah-comment", new Highlight(...list.filter((r) => r !== current)));
    if (current) highlights.set("ah-comment-active", new Highlight(current));
    else highlights.delete("ah-comment-active");
  }
  let placement = null;
  let cursorStyle;
  let hadSelection = false;
  function clearSelectionNotice() {
    if (!hadSelection) return;
    hadSelection = false;
    send({ kind: "selection_cleared" });
  }
  function reportSelection() {
    if (placement !== null) {
      clearSelectionNotice();
      return;
    }
    const sel = getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      clearSelectionNotice();
      return;
    }
    if (sel.toString().trim().length < 2) {
      clearSelectionNotice();
      return;
    }
    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) {
      clearSelectionNotice();
      return;
    }
    const cx = Math.max(0, Math.min(innerWidth, rect.left + rect.width / 2));
    const cy = Math.max(0, Math.min(innerHeight, rect.top));
    const midY = Math.max(0, Math.min(innerHeight, rect.top + rect.height / 2));
    const container = range.commonAncestorContainer;
    const element = container instanceof Element ? container : container.parentElement;
    const anchor = anchorAt(element || document.body, cx, midY);
    const text = quoteOf(range, (anchor.tag && elementFor(anchor)) || document.body);
    if (!text) {
      clearSelectionNotice();
      return;
    }
    hadSelection = true;
    send({ kind: "selection", quote: text.exact, anchor: { ...anchor, text }, x: round(cx), y: round(cy) });
  }
  let tap = null;
  let trailing = null;
  function setPlacement(request) {
    tap = null;
    placement = request;
    cursorStyle?.remove();
    if (request === null) return;
    clearSelectionNotice();
    cursorStyle = document.createElement("style");
    cursorStyle.textContent = "* { cursor: crosshair !important } iframe { pointer-events: none !important } " +
      "@media (pointer: coarse) { * { cursor: pointer !important } }";
    document.head?.appendChild(cursorStyle);
  }
  // A pen or finger can finish a tap without a click. Let native scrolling
  // proceed, then discard compatibility mouse events for that gesture only.
  function intercept(event) {
    if (!event.isTrusted) return;
    if (event.type === "pointerdown") trailing = null;
    if (trailing && !startsWith(event.type, "pointer") && event.detail > 0 &&
        event.timeStamp - trailing.at < 800 &&
        hypot(event.clientX - trailing.x, event.clientY - trailing.y) <= 16) {
      event.stopImmediatePropagation();
      preventDefault(event);
      if (event.type === "click") trailing = null;
      return;
    }
    if (placement === null) return;
    event.stopImmediatePropagation();
    if (event.type === "mousedown" || event.type === "click") preventDefault(event);
    if (startsWith(event.type, "pointer") && (event.pointerType === "touch" || event.pointerType === "pen")) {
      if (event.type === "pointerdown") {
        tap = event.isPrimary && event.button === 0
          ? { id: event.pointerId, x: event.clientX, y: event.clientY, target: event.target }
          : null;
        return;
      }
      if (event.type === "pointercancel") { tap = null; return; }
      if (tap && (event.pointerId !== tap.id ||
          hypot(event.clientX - tap.x, event.clientY - tap.y) > 12)) tap = null;
      if (event.type !== "pointerup") return;
      trailing = { x: event.clientX, y: event.clientY, at: event.timeStamp };
      const start = tap;
      tap = null;
      if (!start || start.target !== event.target || event.clientX < 0 || event.clientY < 0 ||
          event.clientX >= innerWidth || event.clientY >= innerHeight) return;
    } else if (event.type !== "click") return;
    if (!(event.target instanceof Element)) return;
    const rect = event.target.getBoundingClientRect();
    const keyboard = event.type === "click" && event.detail === 0;
    const x = keyboard ? Math.max(0, Math.min(innerWidth, rect.left + rect.width / 2)) : event.clientX;
    const y = keyboard ? Math.max(0, Math.min(innerHeight, rect.top + rect.height / 2)) : event.clientY;
    const request = placement;
    setPlacement(null);
    send({ kind: "picked", request, anchor: anchorAt(event.target, x, y), x, y });
  }
  addEventListener("scroll", () => { tap = null; }, true);
  // A browser may deliver touchend after pointerup has already disarmed the
  // picker. Remember ownership of the gesture through its final touch event.
  // Passive listeners preserve native scrolling and pinch-to-zoom.
  let placingTouch = false;
  function interceptTouch(event) {
    if (!event.isTrusted) return;
    if (event.type === "touchstart" && placement !== null) placingTouch = true;
    if (placingTouch) event.stopImmediatePropagation();
    if (event.touches.length === 0) placingTouch = false;
  }
  for (const name of ["touchstart", "touchmove", "touchend", "touchcancel"]) {
    addEventListener(name, interceptTouch, { capture: true, passive: true });
  }
  for (const name of ["pointerdown", "pointermove", "pointercancel", "pointerup", "mousedown", "mouseup", "click"]) {
    addEventListener(name, intercept, true);
  }
  addEventListener("keydown", (event) => {
    if (placement === null || event.key !== "Escape" || !event.isTrusted) return;
    event.stopImmediatePropagation();
    const request = placement;
    setPlacement(null);
    send({ kind: "cancelled", request });
  }, true);

  let watch = null;
  let ranges = [];
  let resolveTimer = 0;
  let frame = 0;
  let observed = new Set();
  let previous = "";
  const resize = new ResizeObserver(schedule);
  // The page may rewrite itself: look for the passages again shortly after it stops changing.
  const mutation = new MutationObserver(scheduleResolve);
  function scheduleResolve() {
    // A stream of changes must not postpone checking carried passages indefinitely.
    if (!watch?.passages || !resolveTimer) {
      clearTimeout(resolveTimer);
      resolveTimer = setTimeout(resolve, 150);
    }
    schedule();
  }
  function schedule() {
    if (watch?.anchors.length && !frame) frame = requestAnimationFrame(measure);
  }
  let missing = "";
  let passageText = null;
  let revision = 0;
  function inspectPassages() {
    if (!watch?.passages) {
      passageText = null;
      return null;
    }
    const flat = document.body && flatten(document.body, true);
    let text = flat?.text || "";
    if (text === passageText) return flat;
    // Refuse oversize documents entirely. A truncated prefix could hide a duplicate.
    let message = encode({ kind: "passages", revision: revision + 1, text });
    if (message.length > ${MAX_COMMENT_EVENT_CHARS}) {
      text = "";
      if (text === passageText) return null;
      message = encode({ kind: "passages", revision: revision + 1, text });
    }
    revision++;
    passageText = text;
    post(message);
    return text ? flat : null;
  }
  function resolve() {
    resolveTimer = 0;
    const flat = inspectPassages();
    ranges = watch ? watch.anchors.map((anchor) => {
      if (anchor.kind !== "passage") return rangeFor(anchor);
      if (!flat || anchor.revision !== revision || anchor.end > flat.text.length || anchor.start >= anchor.end) return null;
      return rangeAt(flat, anchor.start, anchor.end);
    }) : [];
    hovered = null;
    paint(ranges, watch?.active);
    if (watch) {
      const indexes = [];
      watch.anchors.forEach((anchor, index) => {
        if (anchor.text && !ranges[index]) indexes.push(index);
      });
      const next = watch.request + ":" + indexes.join(",");
      if (next !== missing) {
        missing = next;
        send({ kind: "missing", request: watch.request, indexes });
      }
    }
    schedule();
  }
  // The top-right corner of the passage's last visible line: the marker sits there like a
  // footnote mark, next to the words, never out in a margin whose content we do not know.
  function textPoint(range) {
    const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
    const visible = rects.filter((r) => r.bottom > 0 && r.top < innerHeight);
    const line = visible[visible.length - 1];
    if (!line) return null;
    const x = Math.max(0, Math.min(innerWidth - 1, line.right));
    const y = Math.max(0, Math.min(innerHeight - 1, line.top));
    return { x, y };
  }
  function measure() {
    frame = 0;
    if (!watch?.anchors.length) return;
    const elements = new Set([document.documentElement]);
    if (document.body) elements.add(document.body);
    const points = [];
    watch.anchors.forEach((anchor, index) => {
      const range = ranges[index];
      if (range) {
        const block = blockOf(range);
        elements.add(block);
        const point = textPoint(range);
        if (point) {
          const node = range.commonAncestorContainer;
          const location = anchor.kind === "passage" && watch.active === index
            ? anchorAt(node instanceof Element ? node : node.parentElement, point.x, point.y) : undefined;
          points.push({ index, x: round(point.x), y: round(point.y), text: true, location, ...(highlights ? {} : { plain: true }) });
        }
        return;
      }
      if (anchor.kind !== "html") return;
      const element = anchor.tag ? elementFor(anchor) : null;
      if (element) elements.add(element);
      const point = pointFor(anchor, element);
      if (!point || point.x < 0 || point.x >= innerWidth || point.y < 0 || point.y >= innerHeight) return;
      if (element && !element.contains(document.elementFromPoint(point.x, point.y))) return;
      const bounds = element ? viewportBounds(point.rect) : undefined;
      points.push({ index, x: round(point.x), y: round(point.y), bounds });
    });
    for (const element of observed) if (!elements.has(element)) resize.unobserve(element);
    for (const element of elements) if (!observed.has(element)) resize.observe(element);
    observed = elements;
    const next = encode({ kind: "positions", request: watch.request, points });
    if (next !== previous) {
      previous = next;
      post(next);
    }
  }
  function reveal(anchor, range) {
    if (range) {
      const rect = range.getBoundingClientRect();
      if (rect.top < 0 || rect.bottom > innerHeight) {
        scrollBy({ top: rect.top - innerHeight / 3, behavior: "instant" });
      }
      return;
    }
    if (anchor.kind !== "html") return;
    const element = anchor.tag ? elementFor(anchor) : null;
    element?.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const point = pointFor(anchor, element);
    if (point && (point.x < 0 || point.x >= innerWidth || point.y < 0 || point.y >= innerHeight)) {
      scrollBy({ left: point.x - innerWidth / 2, top: point.y - innerHeight / 2, behavior: "instant" });
    }
  }
  port1.onmessage = (event) => {
    const command = decode(event.data);
    if (command.kind === "placement") setPlacement(command.request);
    if (command.kind === "end_space") {
      setEndSpace(command.on === true);
      schedule();
    }
    if (command.kind === "clear_selection") {
      getSelection()?.removeAllRanges();
      clearSelectionNotice();
    }
    if (command.kind === "watch") {
      watch = command;
      clearTimeout(resolveTimer);
      resolve();
      const anchor = watch.anchors[watch.reveal];
      if (anchor) reveal(anchor, ranges[watch.reveal]);
      if (watch.anchors.length || watch.passages) {
        mutation.observe(document.documentElement, { attributes: true, childList: true, subtree: true, characterData: true });
        // A covered frame can have animation callbacks suspended while the app already
        // shows a match. Return the first geometry with the watch. Scroll still uses rAF.
        if (watch.anchors.some((a) => a.kind === "passage")) {
          cancelAnimationFrame(frame);
          measure();
        }
      } else {
        resize.disconnect();
        mutation.disconnect();
        observed.clear();
      }
    }
  };
  // The highlighted passage under a point: the newest when they overlap. A hover counts a little
  // around each line box (dx, dy), so moving between the lines of one passage stays on it.
  function passageAt(x, y, dx = 0, dy = 0) {
    for (let index = watch ? ranges.length - 1 : -1; index >= 0; index--) {
      const range = ranges[index];
      if (!range) continue;
      for (const r of range.getClientRects()) {
        if (x >= r.left - dx && x <= r.right + dx && y >= r.top - dy && y <= r.bottom + dy) return index;
      }
    }
    return null;
  }
  function activateLink(event, keyboard) {
    if (placement !== null || !event.isTrusted || event.defaultPrevented) return false;
    const path = eventPath(event);
    for (let i = 0; i < path.length; i++) {
      const el = path[i];
      if (!(el instanceof Element) || !isLink(el, "a, area, math [href], math [data-ah-href]")) continue;
      const nativeHref = getAttribute(el, "href") ?? getAttributeNS(el, "http://www.w3.org/1999/xlink", "href");
      if (keyboard && nativeHref !== null) return false;
      const href = trim(nativeHref ?? getAttribute(el, "data-ah-href") ?? "");
      if (!href || startsWith(href, "#") || startsWith(href, "about:srcdoc#")) return false;
      preventDefault(event);
      post(linkPrefix + href);
      return true;
    }
    return false;
  }
  addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.repeat) activateLink(event, true);
  });
  // A click on a highlighted passage (not the end of a selection) opens its thread; any other
  // click that selected nothing tells the app, which closes an open comment.
  addEventListener("click", (event) => {
    if (placement !== null || !event.isTrusted || activateLink(event, false)) return;
    const sel = getSelection();
    if (sel && !sel.isCollapsed) return;
    const index = passageAt(event.clientX, event.clientY);
    if (index !== null) send({ kind: "activate", request: watch.request, index });
    else send({ kind: "dismiss" });
  });
  // Hovering a passage tells the app, which brings up its marker.
  let hovered = null;
  let hoverFrame = 0;
  let pointer = null;
  function reportHover() {
    hoverFrame = 0;
    const index = pointer && placement === null ? passageAt(pointer.x, pointer.y, 4, 8) : null;
    if (index === hovered || !watch) return;
    hovered = index;
    send({ kind: "hover", request: watch.request, index });
  }
  addEventListener("pointermove", (event) => {
    pointer = { x: event.clientX, y: event.clientY };
    if (!hoverFrame) hoverFrame = requestAnimationFrame(reportHover);
  }, { passive: true });
  document.documentElement.addEventListener("pointerleave", () => {
    pointer = null;
    if (!hoverFrame) hoverFrame = requestAnimationFrame(reportHover);
  });
  let pointerDown = false;
  addEventListener("mousedown", () => {
    pointerDown = true;
    if (placement === null) clearSelectionNotice();
  }, true);
  addEventListener("mouseup", () => {
    pointerDown = false;
    if (placement === null) setTimeout(reportSelection, 0);
  });
  addEventListener("keyup", (event) => {
    if (placement === null && (event.shiftKey || event.key === "a" || event.key === "A")) {
      setTimeout(reportSelection, 0);
    }
  });
  document.addEventListener("selectionchange", () => {
    if (placement !== null) return;
    const sel = getSelection();
    if (!sel || sel.isCollapsed) {
      clearSelectionNotice();
    } else if (!pointerDown) {
      reportSelection();
    }
  });
  addEventListener("scroll", () => {
    clearSelectionNotice();
    schedule();
  }, true);
  addEventListener("resize", () => {
    clearSelectionNotice();
    // Media queries can hide a passage or reveal a duplicate without a DOM mutation.
    if (watch?.passages) scheduleResolve();
    else schedule();
  });
  addEventListener("load", schedule, true);
  addEventListener("transitionend", schedule, true);
  parent.postMessage({ type: channel }, "*", [port2]);
})();`;

export const COMMENT_PAGE_SCRIPT_HASH = `sha256-${createHash("sha256").update(COMMENT_PAGE_SCRIPT).digest("base64")}`;
