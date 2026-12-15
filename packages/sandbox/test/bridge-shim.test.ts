import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BRIDGE_MESSAGE_MAX_CHARS } from "../src/bridge-protocol.js";
import {
  SHIM_INTERACTIVE_SCRIPT,
  SHIM_SCRIPT,
  SHIM_SCRIPT_HASH,
  type ShimBridgeCheck,
  shimDocument,
  shimHeaders,
} from "../src/index.js";
import {
  evaluateScript,
  type FakeEvent,
  FakeShimDocument,
  FakeTarget,
  FakeWindow,
  fakeLocation,
} from "./bridge-fakes.js";

const APP = "http://app.hub.test:4410";
const CONTENT = "http://demo.content.hubcontent.test:4420";
const NONCE = "0123456789abcdef0123456789abcdef";
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const CALL = JSON.stringify({ hub: "call", v: 2, id: "0123456789abcdef", method: "state.get", params: {} });
const RESULT = JSON.stringify({ hub: "result", v: 2, id: "0123456789abcdef", ok: true, result: 1 });

class LoggingParent extends FakeTarget {
  constructor(private log: string[]) {
    super("app");
  }
  override postMessage(data: unknown, target: string) {
    const d = data as { type?: string };
    this.log.push(`post ${typeof data === "object" && d ? d.type : "bridge"}`);
    super.postMessage(data, target);
  }
}

function boot(attrs: Record<string, string> = {}, href = `${CONTENT}/__shim/interactive#${NONCE}`) {
  const log: string[] = [];
  const parent = new LoggingParent(log);
  const win = new FakeWindow("shim", parent);
  win.log = log;
  const doc = new FakeShimDocument({ "data-app-origin": APP, "data-sandbox": "allow-scripts", ...attrs });
  const { location, history } = fakeLocation(href, log);
  evaluateScript(
    SHIM_INTERACTIVE_SCRIPT,
    ["window", "document", "location", "history"],
    [win, doc, location, history],
  );
  const render = (over: Partial<FakeEvent> = {}) =>
    win.dispatch({
      data: { type: "render", nonce: NONCE, html: "<p>x</p>" },
      origin: APP,
      source: parent,
      ...over,
    });
  const art = () => doc.frames[0]?.contentWindow as FakeTarget;
  const upward = () => parent.posted.filter((p) => typeof p.data === "string");
  return { log, parent, win, doc, location, render, art, upward };
}
type Booted = ReturnType<typeof boot>;

describe("shim policy", () => {
  it("the static policy names the script's exact hash", () => {
    expect(`sha256-${createHash("sha256").update(SHIM_SCRIPT, "utf8").digest("base64")}`).toBe(
      SHIM_SCRIPT_HASH,
    );
  });
  it("the interactive shim's headers stay unchanged", () => {
    expect(sha(JSON.stringify(shimHeaders("interactive", APP)))).toBe(
      "67d84878e02882d086ae54fc84efbee5f23e11f2066efca8c777fc4779aa3c5a",
    );
    // the static shim ignores the bridge's switches
    expect(shimDocument("static", APP, { shimKeepFragment: true, shimBridgeChecksOff: ["up-type"] })).toBe(
      shimDocument("static", APP),
    );
  });
  it("the interactive shim runs SHIM_INTERACTIVE_SCRIPT, and no switch attribute by default", () => {
    const doc = shimDocument("interactive", APP);
    expect(doc).toContain(`<script>${SHIM_INTERACTIVE_SCRIPT}</script>`);
    expect(doc).not.toContain(SHIM_SCRIPT);
    expect(doc).not.toMatch(/<html[^>]*data-bridge-/);
    expect(
      shimDocument("interactive", APP, {
        shimBridgeChecksOff: ["up-type", "down-nonce"],
        shimBridgeMaxChars: 512,
        shimBridgeReady: "none",
        shimBridgeWrongNonce: true,
        shimKeepFragment: true,
      }),
    ).toContain(
      'data-bridge-off="up-type down-nonce" data-bridge-max="512" data-bridge-ready="none" data-bridge-wrong-nonce="on" data-bridge-keep-fragment="on"',
    );
  });
});

describe("SHIM_INTERACTIVE_SCRIPT: the handshake", () => {
  it("reads the nonce, removes the fragment, registers its listener and posts ready, in that order", () => {
    const b = boot();
    expect(b.log).toEqual([
      `hash #${NONCE}`,
      "replaceState /__shim/interactive",
      "hash ",
      "addEventListener",
      "post ready",
    ]);
    expect(b.location.href).toBe(`${CONTENT}/__shim/interactive`);
    expect(b.parent.posted).toEqual([{ data: { type: "ready", nonce: NONCE, bridge: 2 }, target: APP }]);
  });
  it("posts no ready when the fragment could not be removed", () => {
    const log: string[] = [];
    const parent = new LoggingParent(log);
    const win = new FakeWindow("shim", parent);
    const doc = new FakeShimDocument({ "data-app-origin": APP, "data-sandbox": "allow-scripts" });
    const { location } = fakeLocation(`${CONTENT}/__shim/interactive#${NONCE}`, log);
    const history = { replaceState() {} };
    evaluateScript(
      SHIM_INTERACTIVE_SCRIPT,
      ["window", "document", "location", "history"],
      [win, doc, location, history],
    );
    expect(parent.posted).toEqual([]);
  });
  it("renders once: a second render makes no second frame", () => {
    const b = boot();
    b.render();
    expect(b.doc.frames).toHaveLength(1);
    expect(b.doc.frames[0]?.attrs).toMatchObject({ sandbox: "allow-scripts", srcdoc: "<p>x</p>" });
    expect(b.parent.posted.at(-1)).toEqual({ data: { type: "rendered", nonce: NONCE }, target: APP });
    b.render();
    b.render({ data: { type: "render", nonce: NONCE, html: "<p>second</p>" } });
    expect(b.doc.frames).toHaveLength(1);
  });
  it("refuses a render with a wrong nonce, from another origin, or from another window", () => {
    const b = boot();
    b.render({ data: { type: "render", nonce: "x", html: "" } });
    b.render({ origin: CONTENT });
    b.render({ source: new FakeTarget("other") });
    expect(b.doc.frames).toHaveLength(0);
  });
  it("test switches: ready without bridge, ready with another number, the fragment kept", () => {
    expect(boot({ "data-bridge-ready": "none" }).parent.posted[0]?.data).toEqual({
      type: "ready",
      nonce: NONCE,
    });
    expect(boot({ "data-bridge-ready": "1" }).parent.posted[0]?.data).toEqual({
      type: "ready",
      nonce: NONCE,
      bridge: 1,
    });
    const kept = boot({ "data-bridge-keep-fragment": "on" });
    expect(kept.log).not.toContain("replaceState /__shim/interactive");
    expect(kept.location.href).toBe(`${CONTENT}/__shim/interactive#${NONCE}`);
  });
});

describe("SHIM_INTERACTIVE_SCRIPT: the relay", () => {
  it("passes a message from its artifact up behind the nonce, and one from the app page down without it", () => {
    const b = boot();
    b.win.dispatch({ data: CALL, origin: "null", source: b.art() }); // before render: no artifact yet
    expect(b.upward()).toEqual([]);
    b.render();
    b.win.dispatch({ data: CALL, origin: "null", source: b.art() });
    expect(b.upward()).toEqual([{ data: `${NONCE}\n${CALL}`, target: APP }]);
    b.win.dispatch({ data: `${NONCE}\n${RESULT}`, origin: APP, source: b.parent });
    expect(b.art().posted).toEqual([{ data: RESULT, target: "*" }]);
  });
  it("test switches: a wrong nonce upward, and a small cap", () => {
    const w = boot({ "data-bridge-wrong-nonce": "on" });
    w.render();
    w.win.dispatch({ data: CALL, origin: "null", source: w.art() });
    const sent = w.upward()[0]?.data as string;
    expect(sent.length).toBe(NONCE.length + 1 + CALL.length);
    expect(sent.slice(0, 33)).not.toBe(`${NONCE}\n`);
    expect(sent.slice(33)).toBe(CALL);
    const s = boot({ "data-bridge-max": String(CALL.length) });
    s.render();
    s.win.dispatch({ data: `${CALL} `, origin: "null", source: s.art() });
    s.win.dispatch({ data: CALL, origin: "null", source: s.art() });
    expect(s.upward().map((p) => p.data)).toEqual([`${NONCE}\n${CALL}`]);
  });

  // Each case: an event right in every other way and wrong in that one thing.
  const big = (n: number) => `${CALL}${" ".repeat(n - CALL.length)}`;
  type Case = [ShimBridgeCheck, (b: Booted) => FakeEvent, "up" | "down"];
  const cases: Case[] = [
    ["up-type", (b) => ({ data: new String(CALL), origin: "null", source: b.art() }), "up"],
    [
      "up-length",
      (b) => ({ data: big(BRIDGE_MESSAGE_MAX_CHARS + 1), origin: "null", source: b.art() }),
      "up",
    ],
    ["up-source", () => ({ data: CALL, origin: "null", source: new FakeTarget("nested") }), "up"],
    ["up-origin", (b) => ({ data: CALL, origin: CONTENT, source: b.art() }), "up"],
    [
      "down-type",
      (b) => ({ data: new String(`${NONCE}\n${RESULT}`), origin: APP, source: b.parent }),
      "down",
    ],
    [
      "down-length",
      (b) => ({ data: `${NONCE}\n${big(BRIDGE_MESSAGE_MAX_CHARS + 1)}`, origin: APP, source: b.parent }),
      "down",
    ],
    ["down-origin", (b) => ({ data: `${NONCE}\n${RESULT}`, origin: CONTENT, source: b.parent }), "down"],
    [
      "down-source",
      () => ({ data: `${NONCE}\n${RESULT}`, origin: APP, source: new FakeTarget("rogue") }),
      "down",
    ],
    ["down-nonce", (b) => ({ data: `${"f".repeat(32)}\n${RESULT}`, origin: APP, source: b.parent }), "down"],
  ];
  const passed = (b: Booted, dir: "up" | "down") => (dir === "up" ? b.upward() : b.art().posted);
  for (const [check, wrong, dir] of cases) {
    it(`${check}: dropped; with that check taken out, accepted`, () => {
      const b = boot();
      b.render();
      const e = wrong(b);
      if (check.endsWith("-length")) {
        const extra = dir === "up" ? 0 : 33;
        expect((e.data as string).length).toBe(BRIDGE_MESSAGE_MAX_CHARS + 1 + extra);
      }
      b.win.dispatch(e);
      expect(passed(b, dir), "dropped").toEqual([]);
      const off = boot({ "data-bridge-off": check });
      off.render();
      off.win.dispatch(wrong(off));
      expect(passed(off, dir), "accepted with the check out").toHaveLength(1);
    });
  }
  it("a length of exactly the cap passes, upward and downward", () => {
    const b = boot();
    b.render();
    b.win.dispatch({ data: big(BRIDGE_MESSAGE_MAX_CHARS), origin: "null", source: b.art() });
    b.win.dispatch({ data: `${NONCE}\n${big(BRIDGE_MESSAGE_MAX_CHARS)}`, origin: APP, source: b.parent });
    expect(b.upward()).toHaveLength(1);
    expect(b.art().posted).toHaveLength(1);
  });
});

// Review round 1, F1: once rendered, the shim reads event.data once, and each direction checks
// its type and length before it reads the event's origin or source.
describe("SHIM_INTERACTIVE_SCRIPT reads data once, and type and length first (review F1)", () => {
  const spied = (reads: string[], data: unknown, origin: string, source: unknown): FakeEvent =>
    ({
      get data() {
        reads.push("data");
        return data;
      },
      get origin() {
        reads.push("origin");
        return origin;
      },
      get source() {
        reads.push("source");
        return source;
      },
    }) as FakeEvent;
  const over = (n: number) => "x".repeat(n);
  it("over both caps (the cap plus 34): neither origin nor source is read, and data once", () => {
    const b = boot();
    b.render();
    const reads: string[] = [];
    b.win.dispatch(spied(reads, `${NONCE}\n${over(BRIDGE_MESSAGE_MAX_CHARS + 1)}`, APP, b.parent));
    expect(reads).toEqual(["data"]);
    // the control: the downward length guard taken out, the origin is read
    const o = boot({ "data-bridge-off": "down-length" });
    o.render();
    const r2: string[] = [];
    o.win.dispatch(spied(r2, `${NONCE}\n${over(BRIDGE_MESSAGE_MAX_CHARS + 1)}`, APP, o.parent));
    expect(r2).toContain("origin");
  });
  it("over the upward cap (the cap plus 1) from the artifact: the upward receiver reads no source", () => {
    // Within the downward cap, the downward receiver may read the origin ("null" is not the app's,
    // so it stops there); the upward receiver, which reads the source first, must not.
    const b = boot();
    b.render();
    const reads: string[] = [];
    b.win.dispatch(spied(reads, over(BRIDGE_MESSAGE_MAX_CHARS + 1), "null", b.art()));
    expect(reads).toEqual(["data", "origin"]);
    expect(b.upward()).toEqual([]);
    const o = boot({ "data-bridge-off": "up-length" });
    o.render();
    const r2: string[] = [];
    o.win.dispatch(spied(r2, over(BRIDGE_MESSAGE_MAX_CHARS + 1), "null", o.art()));
    expect(r2).toContain("source");
  });
  it("data that is not a string: no origin or source is read", () => {
    const b = boot();
    b.render();
    const reads: string[] = [];
    b.win.dispatch(spied(reads, { hub: "call" }, "null", b.art()));
    expect(reads).toEqual(["data"]);
  });
});

// Review round 2, F7: before render a string is dropped on its data alone; it never reaches the
// handshake. After render a non-string is dropped on its data alone.
describe("SHIM_INTERACTIVE_SCRIPT drops what neither phase takes, reading only data (review F7)", () => {
  const spied = (reads: string[], data: unknown, origin: string, source: unknown): FakeEvent =>
    ({
      get data() {
        reads.push("data");
        return data;
      },
      get origin() {
        reads.push("origin");
        return origin;
      },
      get source() {
        reads.push("source");
        return source;
      },
    }) as FakeEvent;
  it("before render, a string reads nothing but data, and renders nothing", () => {
    const b = boot();
    const reads: string[] = [];
    b.win.dispatch(spied(reads, "x".repeat(BRIDGE_MESSAGE_MAX_CHARS + 40), APP, b.parent));
    b.win.dispatch(spied(reads, `${NONCE}\n${RESULT}`, APP, b.parent));
    expect(reads).toEqual(["data", "data"]);
    expect(b.doc.frames).toHaveLength(0);
  });
  it("before render, the render object is read for origin and source, and renders", () => {
    const b = boot();
    const reads: string[] = [];
    b.win.dispatch(spied(reads, { type: "render", nonce: NONCE, html: "<p>x</p>" }, APP, b.parent));
    expect(reads).toEqual(["data", "origin", "source"]);
    expect(b.doc.frames).toHaveLength(1);
  });
  it("after render, a non-string reads nothing but data; with a type check switched off it goes on", () => {
    const b = boot();
    b.render();
    const reads: string[] = [];
    b.win.dispatch(spied(reads, { hub: "call" }, "null", b.art()));
    expect(reads).toEqual(["data"]);
    const o = boot({ "data-bridge-off": "up-type" });
    o.render();
    o.win.dispatch({ data: { hub: "call" }, origin: "null", source: o.art() });
    expect(o.upward()).toHaveLength(1);
  });
});
