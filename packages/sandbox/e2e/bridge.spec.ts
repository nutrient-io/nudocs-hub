// The bridge relay (step 4; docs/ARCHITECTURE.md, "The relay's tests"). Each test
// names the one check it proves; its attack is right in every other way (the right window where
// the window is not what is tested, the right origin, this mount's real nonce, which the
// harness's viewer hands to the test as window.__nonce, a complete valid message). Each has a
// control in scripts/controls.ts that takes out that one check and must make it fail on the
// assertion its BREACHES entry names. No fixed waits: each "nothing happened" is read after a
// later message the same path carried, or after the held answer was let go.
import { request as httpRequest } from "node:http";
import { expect, type Frame, type Page, type Route, test } from "@playwright/test";
import {
  APP_ORIGIN,
  CONTENT_TEMPLATE,
  CTL,
  STUB_BRIDGE_MAX_BYTES,
  STUB_SHIM_SMALL_CAP,
} from "../harness/config.js";
import { BRIDGE_FILE_CHUNK_BYTES, BRIDGE_MESSAGE_MAX_CHARS, contentOriginFor } from "../src/index.js";
import { login, note, openArtifact, resetLogs, waitForArtifact } from "./helpers.js";

interface Seen {
  fromShim: boolean;
  type: string;
  text: string;
}
type Settled = { ok: true; v: unknown } | { ok: false; e: Record<string, unknown> };
declare global {
  interface Window {
    __seen: Seen[];
    __bridgeCalls: string[];
    __nonce: string;
    __renderId: string;
    __pending: Record<string, Promise<Settled>>;
    hub: { capabilities: readonly string[]; call(method: string, params?: unknown): Promise<unknown> };
  }
}

const originOf = (id: string) => contentOriginFor(CONTENT_TEMPLATE, id);
let seq = 0;
/** A fresh call id (16 hex) for one attack or sentinel, so the records can be searched for it. */
const newId = (tag: number) =>
  `${tag.toString(16).padStart(4, "0")}${(seq++).toString(16).padStart(12, "0")}`;
const callText = (id: string, method = "state.get", params: Record<string, unknown> = { key: "k" }) =>
  JSON.stringify({ hub: "call", v: 2, id, method, params });
const resultText = (id: string, result: unknown) =>
  JSON.stringify({ hub: "result", v: 2, id, ok: true, result });

async function openBridge(page: Page, id: string): Promise<Frame> {
  await resetLogs();
  await login(page, "alice");
  await openArtifact(page, id);
  return waitForArtifact(page);
}
/** hub.call in the artifact, settled into a plain value. */
const callIn = (art: Frame, method: string, params?: unknown): Promise<Settled> =>
  art.evaluate(
    ([m, p]) =>
      window.hub.call(m as string, p).then(
        (v) => ({ ok: true as const, v }),
        (e) => ({ ok: false as const, e: { ...e } }),
      ),
    [method, params] as const,
  );
/** Starts a call in the artifact and leaves it waiting; its settled value is read with settledIn. */
const startIn = (art: Frame, name: string, method: string, params: unknown) =>
  art.evaluate(
    ([n, m, p]) => {
      window.__pending = window.__pending ?? {};
      window.__pending[n as string] = window.hub.call(m as string, p).then(
        (v) => ({ ok: true as const, v }),
        (e) => ({ ok: false as const, e: { ...e } }),
      );
    },
    [name, method, params] as const,
  );
const settledIn = (art: Frame, name: string) =>
  art.evaluate((n) => window.__pending[n] as Promise<Settled>, name);
/** Posts a string (or anything) from the artifact to its parent, the shim, as the page's script does. */
const postFromArtifact = (art: Frame, data: unknown) =>
  art.evaluate((d) => window.parent.postMessage(d, "*"), data);
const seen = (page: Page) => page.evaluate(() => window.__seen);
/** What the shim frame sent this page, as strings, the nonce left on. */
const fromShim = async (page: Page) => (await seen(page)).filter((s) => s.fromShim).map((s) => s.text);
const bridgeCalls = (page: Page) => page.evaluate(() => window.__bridgeCalls);
const nonceOf = (page: Page) => page.evaluate(() => window.__nonce);
const stubHub = async () =>
  (await (await fetch(`${CTL}/__debug/bridge`)).json()) as {
    calls: { id: string; method: string; status: number }[];
    state: Record<string, Record<string, unknown>>;
  };

/** Waits until the page's record shows a message holding `id` (from the shim or not). */
async function arrived(page: Page, id: string, from: "shim" | "other", what: string) {
  await expect
    .poll(
      async () => (await seen(page)).some((s) => s.fromShim === (from === "shim") && s.text.includes(id)),
      {
        message: `fixture: ${what} reached the app page`,
        timeout: 10_000,
      },
    )
    .toBe(true);
}

/** A frame of the test's own in the viewer page, at `src`, ready to evaluate in. */
async function rogueFrame(page: Page, src: string, mark: string): Promise<Frame> {
  await page.evaluate(
    ([s, m]) => {
      const f = document.createElement("iframe");
      f.src = s as string;
      f.id = m as string;
      document.body.appendChild(f);
    },
    [src, mark] as const,
  );
  let rogue: Frame | undefined;
  await expect
    .poll(
      () => {
        rogue = page.frames().find((f) => !f.isDetached() && f.url().includes(mark));
        return Boolean(rogue);
      },
      { timeout: 10_000 },
    )
    .toBe(true);
  if (!rogue) throw new Error(`rogue frame ${mark} not found`);
  await rogue.waitForLoadState();
  return rogue;
}

/** Holds every request to the stub hub's bridge until the test lets it go. */
async function holdBridge(page: Page, id: string) {
  const held: Route[] = [];
  await page.route(`${APP_ORIGIN}/api/artifacts/${id}/bridge`, (route) => {
    held.push(route);
  });
  return held;
}

// ---------------------------------------------------------------------------- B1-B5: who may speak
test("B1 the app page's check of the sending window: a second frame on the content origin is not the shim", async ({
  page,
}) => {
  const art = await openBridge(page, "bridge");
  expect(await callIn(art, "state.get", { key: "b1" }), "fixture: the relay serves a call").toMatchObject({
    ok: true,
  });
  const nonce = await nonceOf(page);
  const rogue = await rogueFrame(page, `${originOf("bridge")}/__shim/interactive?rogue=b1`, "rogue=b1");
  const attack = newId(0xb1);
  await rogue.evaluate(([n, m, app]) => window.parent.postMessage(`${n}\n${m}`, app as string), [
    nonce,
    callText(attack),
    APP_ORIGIN,
  ] as const);
  // the page's own listener and the broker see the same event in one dispatch
  await arrived(page, attack, "other", "the second frame's message");
  expect(
    (await bridgeCalls(page)).some((m) => m.includes(attack)),
    "the app page must not pass on a call from a window that is not its shim",
  ).toBe(false);
});

test("B2 the app page's check of the nonce: its own shim behind a wrong nonce", async ({ page }) => {
  const art = await openBridge(page, "bwrongnonce");
  const nonce = await nonceOf(page);
  const attack = newId(0xb2);
  await postFromArtifact(art, callText(attack));
  await arrived(page, attack, "shim", "the call behind a wrong nonce");
  const sent = (await fromShim(page)).find((t) => t.includes(attack)) as string;
  expect(
    sent.slice(0, 33),
    "fixture: the harness's shim sent it behind a nonce that is not the mount's",
  ).not.toBe(`${nonce}\n`);
  expect(
    (await bridgeCalls(page)).some((m) => m.includes(attack)),
    "the app page must not pass on a call behind a wrong nonce",
  ).toBe(false);
});

test("B3 the shim's check of the sending window, downward: a second frame on the app origin is not the app page", async ({
  page,
}) => {
  const held = await holdBridge(page, "bridge");
  const art = await openBridge(page, "bridge");
  await startIn(art, "b3", "state.get", { key: "b3" });
  await expect.poll(() => held.length, { message: "fixture: the waiting call reached the hub" }).toBe(1);
  const id = JSON.parse((await bridgeCalls(page))[0] as string).id as string;
  const nonce = await nonceOf(page);
  const rogue = await rogueFrame(page, `${APP_ORIGIN}/blank?rogue-app=b3`, "rogue-app=b3");
  await rogue.evaluate(
    ([n, m, origin]) => {
      const shim = window.parent.document.getElementById("shim-frame") as HTMLIFrameElement;
      (shim.contentWindow as Window).postMessage(`${n}\n${m}`, origin as string);
    },
    [nonce, resultText(id, { value: "forged", version: 99 }), originOf("bridge")] as const,
  );
  await held[0]?.continue();
  expect(
    await settledIn(art, "b3"),
    "the shim must not pass on a result from a window that is not the app page",
  ).toEqual({ ok: true, v: { value: null, version: 0 } });
});

test("B4 the shim's check of the nonce: the app page behind a wrong nonce", async ({ page }) => {
  const held = await holdBridge(page, "bridge");
  const art = await openBridge(page, "bridge");
  await startIn(art, "b4", "state.get", { key: "b4" });
  await expect.poll(() => held.length, { message: "fixture: the waiting call reached the hub" }).toBe(1);
  const id = JSON.parse((await bridgeCalls(page))[0] as string).id as string;
  const nonce = await nonceOf(page);
  const wrong = nonce.replace(/./g, (c) => (c === "f" ? "e" : "f"));
  await page.evaluate(
    ([m, origin]) => {
      const shim = document.getElementById("shim-frame") as HTMLIFrameElement;
      (shim.contentWindow as Window).postMessage(m as string, origin as string);
    },
    [`${wrong}\n${resultText(id, { value: "forged", version: 99 })}`, originOf("bridge")] as const,
  );
  await held[0]?.continue();
  expect(await settledIn(art, "b4"), "the shim must not pass on a result behind a wrong nonce").toEqual({
    ok: true,
    v: { value: null, version: 0 },
  });
});

test("B5 the shim's check of the sending window, upward: a frame inside the artifact is not the artifact", async ({
  page,
}) => {
  const art = await openBridge(page, "bridge");
  const attack = newId(0xb5);
  const sentinel = newId(0xb5);
  // The inner frame posts the call to the shim (its parent's parent) with origin "null", like the
  // artifact's own, and then tells the artifact its origin; on that, the artifact posts a
  // sentinel along the same path, after the inner frame's call.
  const innerOrigin = await art.evaluate(
    ([a, s]) =>
      new Promise<string>((resolve) => {
        window.addEventListener("message", (e) => {
          if (!e.data || typeof e.data !== "object" || !("b5origin" in e.data)) return;
          window.parent.postMessage(s, "*");
          resolve(String(e.data.b5origin));
        });
        const f = document.createElement("iframe");
        f.srcdoc = `<script>parent.parent.postMessage(${JSON.stringify(a)}, "*");parent.postMessage({ b5origin: self.origin }, "*");</script>`;
        document.body.appendChild(f);
      }),
    [callText(attack), callText(sentinel)] as const,
  );
  expect(innerOrigin, "fixture: the inner frame's origin is null, like the artifact's").toBe("null");
  await arrived(page, sentinel, "shim", "the artifact's sentinel");
  expect(
    (await fromShim(page)).some((t) => t.includes(attack)),
    "the shim must not pass on a message from a frame inside the artifact",
  ).toBe(false);
});

// ---------------------------------------------------------------------------- B6: one version
test("B6 the two protocol numbers must be equal: a shim without bridge, or with bridge 1, gives no bridge", async ({
  page,
}, ti) => {
  test.setTimeout(60_000);
  for (const [id, what] of [
    ["bsixnone", "whose ready has no bridge field"],
    ["bsixone", "whose ready says bridge: 1"],
  ] as const) {
    const art = await openBridge(page, id);
    const r = await callIn(art, "state.get", { key: "b6" });
    note(ti, id, r);
    expect(r, `a mount whose shim ${what} must have no bridge`).toEqual({
      ok: false,
      e: { code: "unavailable", message: "The bridge is not available." },
    });
    expect(
      await bridgeCalls(page),
      `a mount whose shim ${what} must have no bridge (no call left the page)`,
    ).toEqual([]);
    expect((await stubHub()).calls, "fixture: the hub was not called").toEqual([]);
  }
  const art = await openBridge(page, "bridge");
  expect(await callIn(art, "state.get", { key: "b6" }), "fixture: the real shim is served").toEqual({
    ok: true,
    v: { value: null, version: 0 },
  });
});

// ---------------------------------------------------------------------------- B7: the fragment
test("B7 the fragment is gone before a page exists: the artifact's addresses hold no nonce", async ({
  page,
}, ti) => {
  const art = await openBridge(page, "bridge");
  const nonce = await nonceOf(page);
  expect(nonce, "fixture: the viewer gave the test the mount's nonce").toMatch(/^[0-9a-f]{32}$/);
  const r = await art.evaluate(() => ({
    baseURI: document.baseURI,
    href: location.href,
    referrer: document.referrer,
  }));
  note(ti, "artifact", r);
  note(
    ti,
    "shim frame url",
    page
      .frames()
      .find((f) => f.url().includes("/__shim/"))
      ?.url() ?? "",
  );
  expect(r.href, "the artifact's address must not hold the nonce").not.toContain(nonce);
  expect(r.baseURI, "the artifact's base address must not hold the nonce").not.toContain(nonce);
  expect(r.referrer, "the artifact's referrer must not hold the nonce").not.toContain(nonce);
});

// ---------------------------------------------------------------------------- B8: strings only
// Two tests, one check each (review round 1): each B8 control is credited only on its own
// test's assertion. Each posts its attack and then a sentinel along the same path.
test("B8a the shim sends on nothing that is not a string: an object shaped like a call", async ({ page }) => {
  const art = await openBridge(page, "bsmallcap");
  const notString = newId(0xb8a);
  const sentinel = newId(0xb8a);
  await postFromArtifact(art, {
    hub: "call",
    v: 2,
    id: notString,
    method: "state.get",
    params: { key: "k" },
  });
  await postFromArtifact(art, callText(sentinel));
  await arrived(page, sentinel, "shim", "the artifact's sentinel");
  expect(
    (await fromShim(page)).filter((t) => t.includes(notString) || t.includes("[object Object]")),
    "the shim must not pass on a message that is not a string",
  ).toEqual([]);
});

test("B8b the shim sends on nothing over its cap: a valid call one character over a small cap", async ({
  page,
}) => {
  const art = await openBridge(page, "bsmallcap");
  const over = newId(0xb8b);
  const sentinel = newId(0xb8b);
  const overText = callText(over, "state.set", {
    key: "k",
    value: "x".repeat(STUB_SHIM_SMALL_CAP + 1 - callText(over, "state.set", { key: "k", value: "" }).length),
  });
  expect(overText.length, "fixture: the call is one character over the shim's cap").toBe(
    STUB_SHIM_SMALL_CAP + 1,
  );
  await postFromArtifact(art, overText);
  await postFromArtifact(art, callText(sentinel));
  await arrived(page, sentinel, "shim", "the artifact's sentinel");
  expect(
    (await fromShim(page)).filter((t) => t.includes(over)),
    "the shim must not pass on a message over its cap",
  ).toEqual([]);
});

// ---------------------------------------------------------------------------- B9-B11: the hub
test("B9 the hub checks the capability: a state.set from a page whose item has no approval stores nothing", async ({
  page,
}) => {
  const art = await openBridge(page, "bnoapproval");
  expect(await art.evaluate(() => window.hub.capabilities), "fixture: the page was given nothing").toEqual(
    [],
  );
  const r = await callIn(art, "state.set", { key: "b9", value: "stored" });
  expect(
    (await stubHub()).calls.some((c) => c.id === "bnoapproval" && c.method === "state.set"),
    "fixture: the call reached the hub",
  ).toBe(true);
  expect(
    (await stubHub()).state.bnoapproval ?? {},
    "the hub must store nothing for a page whose item has no approval",
  ).toEqual({});
  expect(r).toMatchObject({ ok: false, e: { code: "not_approved", capability: "state" } });
});

test("B10 the hub checks the size: a direct request over its body limit is refused", async ({ page }) => {
  await openBridge(page, "bridge");
  const id = newId(0xb10);
  const pad = (bytes: number) =>
    callText(id, "state.set", {
      key: "k",
      value: "x".repeat(bytes - callText(id, "state.set", { key: "k", value: "" }).length),
    });
  const send = (body: string) =>
    page.evaluate(
      async ([b]) => {
        const r = await fetch("/api/artifacts/bridge/bridge", {
          method: "POST",
          body: b as string,
          headers: {
            "content-type": "application/json",
            "x-hub-request": "1",
            "x-hub-render": window.__renderId,
          },
        });
        return { status: r.status, body: await r.json() };
      },
      [body] as const,
    );
  const at = await send(pad(STUB_BRIDGE_MAX_BYTES));
  expect(at, "fixture: a body at the limit is served").toMatchObject({ status: 200, body: { ok: true } });
  const over = await send(pad(STUB_BRIDGE_MAX_BYTES + 1));
  expect(over.status, "the hub must refuse a body over its limit").toBe(413);
  expect(over.body).toEqual({
    ok: false,
    error: { code: "too_large", message: "The message or the value is too large." },
  });
  // Final review, F2: the streamed count, with no Content-Length. A valid call of two-byte
  // characters, one byte over the stub's limit in UTF-8 and far under it in characters, sent from
  // here in chunks that split a character, so only the stub's byte count can refuse it.
  const head = callText(id, "state.set", { key: "k", value: "" });
  const twoByte = Math.floor((STUB_BRIDGE_MAX_BYTES + 1 - head.length) / 2);
  const ascii = STUB_BRIDGE_MAX_BYTES + 1 - head.length - 2 * twoByte;
  const multi = callText(id, "state.set", { key: "k", value: `${"é".repeat(twoByte)}${"x".repeat(ascii)}` });
  const bytes = Buffer.from(multi, "utf8");
  expect(bytes.length, "fixture: one byte over the limit in UTF-8").toBe(STUB_BRIDGE_MAX_BYTES + 1);
  expect(multi.length, "fixture: under the limit in characters").toBeLessThan(STUB_BRIDGE_MAX_BYTES);
  const cookie = (await page.context().cookies(APP_ORIGIN)).map((c) => `${c.name}=${c.value}`).join("; ");
  const renderId = await page.evaluate(() => window.__renderId);
  const streamed = await new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: new URL(APP_ORIGIN).port,
        method: "POST",
        path: "/api/artifacts/bridge/bridge",
        headers: {
          host: new URL(APP_ORIGIN).host,
          cookie,
          "content-type": "application/json",
          "x-hub-request": "1",
          "x-hub-render": renderId,
        },
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on("data", (c: Buffer) => parts.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(parts).toString("utf8")) }),
        );
      },
    );
    req.on("error", reject);
    // an odd split lands inside a two-byte character
    for (let i = 0; i < bytes.length; i += 1001) req.write(bytes.subarray(i, i + 1001));
    req.end();
  });
  expect(streamed.status, "the hub must refuse a body over its limit, streamed with no Content-Length").toBe(
    413,
  );
  expect(streamed.body).toEqual({
    ok: false,
    error: { code: "too_large", message: "The message or the value is too large." },
  });
});

test("B11 the hub checks the rate: of valid calls against a rate of 3 the fourth is rate_limited", async ({
  page,
}) => {
  const art = await openBridge(page, "brate");
  const first: Settled[] = [];
  for (let i = 0; i < 3; i++) first.push(await callIn(art, "state.get", { key: `b11-${i}` }));
  expect(
    first.map((r) => r.ok),
    "fixture: three calls within the rate are served",
  ).toEqual([true, true, true]);
  const fourth = await callIn(art, "state.get", { key: "b11-3" });
  expect(fourth.ok === false && fourth.e.code, "the fourth call must be rate_limited").toBe("rate_limited");
  expect(fourth).toMatchObject({ e: { retry_after_ms: 10_000 } });
});

test("B12 chunked files.add and files.get round-trip multi-chunk binary data strictly as bounded strings", async ({
  page,
}) => {
  const art = await openBridge(page, "bridge");
  const size = BRIDGE_FILE_CHUNK_BYTES * 2 + 123;
  const roundTrip = await art.evaluate(async (len) => {
    const src = new Uint8Array(len);
    for (let i = 0; i < len; i++) src[i] = (i * 73 + 19) & 0xff;
    const added = (await window.hub.call("files.add", {
      name: "multi.bin",
      media_type: "application/octet-stream",
      data: src,
    })) as { id: string; name: string; media_type: string; size: number };
    const got = (await window.hub.call("files.get", { id: added.id })) as {
      id: string;
      name: string;
      media_type: string;
      size: number;
      data: Uint8Array;
    };
    let matches = got.data instanceof Uint8Array && got.data.byteLength === len;
    if (matches) {
      for (let i = 0; i < len; i++) {
        if (got.data[i] !== src[i]) {
          matches = false;
          break;
        }
      }
    }
    return {
      added,
      gotMeta: { id: got.id, name: got.name, media_type: got.media_type, size: got.size },
      matches,
    };
  }, size);
  expect(roundTrip.matches).toBe(true);
  expect(roundTrip.added).toMatchObject({ name: "multi.bin", media_type: "application/octet-stream", size });
  expect(roundTrip.gotMeta).toEqual({
    id: roundTrip.added.id,
    name: "multi.bin",
    media_type: "application/octet-stream",
    size,
  });
  const shimMsgs = (await seen(page)).filter((s) => s.fromShim);
  expect(shimMsgs.length).toBeGreaterThanOrEqual(4); // hello + start + 3 chunks
  for (const m of shimMsgs) {
    if (m.type === "string") {
      expect(m.text.length).toBeLessThanOrEqual(BRIDGE_MESSAGE_MAX_CHARS + 33);
    }
  }
});
