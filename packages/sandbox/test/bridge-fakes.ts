// Fake windows, documents and message events for the relay's unit tests. The browser scripts
// are template-literal strings; a test evaluates their text with `new Function` against these
// objects and hands them made-up `message` events, so that each check can be shown to drop an
// event wrong in that one thing, and to accept it with that check taken out.

export interface FakeEvent {
  data: unknown;
  origin: string;
  source: unknown;
}
type Listener = (e: FakeEvent) => void;

/** A window another frame can post to: it records what it was sent. */
export class FakeTarget {
  posted: { data: unknown; target: string }[] = [];
  constructor(readonly name: string) {}
  postMessage(data: unknown, target: string) {
    this.posted.push({ data, target });
  }
}

/** A window a script runs in: listeners, timers from the (fake) global clock, crypto. */
export class FakeWindow extends FakeTarget {
  listeners: Listener[] = [];
  log: string[] = [];
  crypto = globalThis.crypto;
  constructor(
    name: string,
    readonly parent: unknown,
  ) {
    super(name);
  }
  addEventListener(type: string, fn: Listener) {
    if (type === "message") {
      this.log.push("addEventListener");
      this.listeners.push(fn);
    }
  }
  removeEventListener(type: string, fn: Listener) {
    if (type === "message") this.listeners = this.listeners.filter((l) => l !== fn);
  }
  setTimeout(fn: () => void, ms: number) {
    return setTimeout(fn, ms);
  }
  clearTimeout(t: ReturnType<typeof setTimeout>) {
    clearTimeout(t);
  }
  dispatch(e: FakeEvent) {
    for (const l of [...this.listeners]) l(e);
  }
}

export const evaluateScript = (text: string, names: string[], values: unknown[]) =>
  new Function(...names, text)(...values);

/** A minimal document for the shim's script: <html> attributes and iframe creation. */
export class FakeShimDocument {
  frames: FakeIframe[] = [];
  documentElement: { getAttribute(n: string): string | null };
  body = { appendChild: (f: FakeIframe) => this.frames.push(f) };
  constructor(attrs: Record<string, string>) {
    this.documentElement = { getAttribute: (n) => (n in attrs ? (attrs[n] as string) : null) };
  }
  createElement(tag: string) {
    if (tag !== "iframe") throw new Error(`unexpected element ${tag}`);
    return new FakeIframe();
  }
}
export class FakeIframe {
  attrs: Record<string, string> = {};
  id = "";
  contentWindow = new FakeTarget("artifact");
  setAttribute(n: string, v: string) {
    this.attrs[n] = v;
  }
}

/** location + history: replaceState rewrites the address and is logged in `log`. */
export function fakeLocation(href: string, log: string[]) {
  const u = new URL(href);
  const location = {
    get hash() {
      log.push(`hash ${u.hash}`);
      return u.hash;
    },
    get pathname() {
      return u.pathname;
    },
    get search() {
      return u.search;
    },
    get href() {
      return u.href;
    },
  };
  const history = {
    replaceState(_s: unknown, _t: string, url: string) {
      log.push(`replaceState ${url}`);
      const next = new URL(url, u.href);
      u.hash = next.hash;
      u.pathname = next.pathname;
      u.search = next.search;
    },
  };
  return { location, history };
}
