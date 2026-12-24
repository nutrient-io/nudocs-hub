import assert from "node:assert/strict";
import test from "node:test";
import { MAX_HTML_BYTES, prepareHubHtml, reservePreviewInput } from "./render.mjs";

test("preview admission refuses invalid sizes and canceled readers before R2 access", async () => {
  for (const size of [-1, 0.1, Infinity, NaN, MAX_HTML_BYTES + 1]) {
    await assert.rejects(reservePreviewInput(size), { name: "HtmlRenderError", reason: "input_limit" });
  }
  const stop = new AbortController();
  stop.abort();
  await assert.rejects(reservePreviewInput(1, stop.signal), { name: "AbortError" });
  await assert.rejects(prepareHubHtml("é".repeat(MAX_HTML_BYTES / 2 + 1), { mode: "static" }), {
    reason: "input_limit",
  });
});

test("per-isolate preview budget bounds bytes, releases once and admits the next request", async () => {
  const held = [];
  try {
    for (let i = 0; i < 16; i++) held.push(await reservePreviewInput(MAX_HTML_BYTES));
    await assert.rejects(reservePreviewInput(1), { reason: "busy" });
    const release = held.pop();
    release();
    release();
    held.push(await reservePreviewInput(MAX_HTML_BYTES));
    await assert.rejects(reservePreviewInput(1), { reason: "busy" });
  } finally {
    for (const release of held) release();
  }
  const release = await reservePreviewInput(MAX_HTML_BYTES);
  release();
});

test("even empty previews are bounded by the concurrent reader limit", async () => {
  const held = [];
  try {
    for (let i = 0; i < 64; i++) held.push(await reservePreviewInput(0));
    await assert.rejects(reservePreviewInput(0), { reason: "busy" });
  } finally {
    for (const release of held) release();
  }
  const release = await reservePreviewInput(0);
  release();
});
