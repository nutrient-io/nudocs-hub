import { describe, expect, it } from "vitest";
import {
  decodeCommentEvent,
  MAX_COMMENT_EVENT_CHARS,
  MAX_COMMENT_QUOTE_CHARS,
} from "../src/comment-protocol.js";

describe("decodeCommentEvent", () => {
  it("accepts only bounded plain passage snapshots with valid revisions", () => {
    const snapshot = { kind: "passages", revision: 2, text: "Example" };
    const decode = (fields: object) => decodeCommentEvent(JSON.stringify({ ...snapshot, ...fields }));
    expect(decode({ html: "<div>" })).toEqual(snapshot);
    expect(decode({ revision: -1 })).toBeNull();
    expect(decode({ revision: 0.5 })).toBeNull();
    expect(decode({ text: ["bad"] })).toBeNull();
    expect(decode({ text: "x".repeat(MAX_COMMENT_EVENT_CHARS) })).toBeNull();
  });

  it("only accepts a valid element point without text for a selected passage", () => {
    const point = { kind: "html", path: [2], tag: "p", x: 0, y: 0 };
    const read = (location: object) =>
      decodeCommentEvent(
        JSON.stringify({
          kind: "positions",
          request: 1,
          points: [{ index: 0, x: 5, y: 6, text: true, location }],
        }),
      );
    expect(read(point)).not.toBeNull();
    expect(read({ ...point, path: [-1] })).toBeNull();
    expect(read({ ...point, text: { exact: "unneeded" } })).toBeNull();
  });

  it("decodes ready and selection_cleared without a request id", () => {
    expect(decodeCommentEvent(JSON.stringify({ kind: "ready" }))).toEqual({ kind: "ready" });
    expect(decodeCommentEvent(JSON.stringify({ kind: "selection_cleared" }))).toEqual({
      kind: "selection_cleared",
    });
  });

  it("decodes a valid text-selection comment event", () => {
    const raw = JSON.stringify({
      kind: "selection",
      quote: "Revenue grew 34% YoY",
      anchor: {
        kind: "html",
        path: [0, 2],
        id: "summary",
        tag: "p",
        x: 0.42,
        y: 0.5,
        text: { exact: "Revenue grew 34% YoY", prefix: "In Q3, ", suffix: " on new seats." },
      },
      x: 320.5,
      y: 184,
    });
    expect(decodeCommentEvent(raw)).toEqual({
      kind: "selection",
      quote: "Revenue grew 34% YoY",
      anchor: {
        kind: "html",
        path: [0, 2],
        id: "summary",
        tag: "p",
        x: 0.42,
        y: 0.5,
        text: { exact: "Revenue grew 34% YoY", prefix: "In Q3, ", suffix: " on new seats." },
      },
      x: 320.5,
      y: 184,
    });
  });

  it("rejects empty or oversized selection quotes and invalid coordinates", () => {
    expect(
      decodeCommentEvent(
        JSON.stringify({
          kind: "selection",
          quote: "",
          anchor: { kind: "html", path: [0], tag: "p", x: 0.5, y: 0.5 },
          x: 100,
          y: 100,
        }),
      ),
    ).toBeNull();
    expect(
      decodeCommentEvent(
        JSON.stringify({
          kind: "selection",
          quote: "x".repeat(MAX_COMMENT_QUOTE_CHARS + 1),
          anchor: { kind: "html", path: [0], tag: "p", x: 0.5, y: 0.5 },
          x: 100,
          y: 100,
        }),
      ),
    ).toBeNull();
    expect(
      decodeCommentEvent(
        JSON.stringify({
          kind: "selection",
          quote: "Valid quote",
          anchor: { kind: "html", path: [0], tag: "p", x: 0.5, y: 0.5 },
          x: -10,
          y: 100,
        }),
      ),
    ).toBeNull();
  });

  it("rejects anchors without a kind, with a bad passage, or of another kind", () => {
    const selection = (anchor: unknown) =>
      decodeCommentEvent(JSON.stringify({ kind: "selection", quote: "Valid quote", anchor, x: 1, y: 1 }));
    expect(selection({ path: [0], tag: "p", x: 0.5, y: 0.5 })).toBeNull();
    expect(selection({ kind: "text", text: { exact: "Valid quote" } })).toBeNull();
    expect(
      selection({ kind: "html", path: [0], tag: "p", x: 0.5, y: 0.5, text: { exact: "  " } }),
    ).toBeNull();
    expect(
      selection({
        kind: "html",
        path: [0],
        tag: "p",
        x: 0.5,
        y: 0.5,
        text: { exact: "a", prefix: "p".repeat(65) },
      }),
    ).toBeNull();
  });

  it("decodes a click on a highlighted passage", () => {
    expect(decodeCommentEvent(JSON.stringify({ kind: "activate", request: 3, index: 1 }))).toEqual({
      kind: "activate",
      request: 3,
      index: 1,
    });
    expect(decodeCommentEvent(JSON.stringify({ kind: "activate", request: 3, index: -1 }))).toBeNull();
    expect(decodeCommentEvent(JSON.stringify({ kind: "activate", index: 1 }))).toBeNull();
  });

  it("keeps the passage flag on positions and refuses any other value", () => {
    const positions = (text: unknown) =>
      decodeCommentEvent(
        JSON.stringify({ kind: "positions", request: 1, points: [{ index: 0, x: 5, y: 6, text }] }),
      );
    expect(positions(true)).toEqual({
      kind: "positions",
      request: 1,
      points: [{ index: 0, x: 5, y: 6, text: true }],
    });
    expect(positions("yes")).toBeNull();
  });

  it("decodes the passages the page could not find, hovering, and an unpainted passage", () => {
    const decode = (event: object) => decodeCommentEvent(JSON.stringify(event));
    expect(decode({ kind: "missing", request: 2, indexes: [0, 3] })).toEqual({
      kind: "missing",
      request: 2,
      indexes: [0, 3],
    });
    expect(decode({ kind: "missing", request: 2, indexes: [-1] })).toBeNull();
    expect(decode({ kind: "missing", request: 2, indexes: "0" })).toBeNull();
    expect(decode({ kind: "hover", request: 2, index: 1 })).toEqual({ kind: "hover", request: 2, index: 1 });
    expect(decode({ kind: "hover", request: 2, index: null })).toEqual({
      kind: "hover",
      request: 2,
      index: null,
    });
    expect(decode({ kind: "hover", request: 2, index: 1.5 })).toBeNull();
    expect(decode({ kind: "dismiss" })).toEqual({ kind: "dismiss" });
    const point = (plain: unknown) =>
      decode({ kind: "positions", request: 1, points: [{ index: 0, x: 1, y: 1, text: true, plain }] });
    expect(point(true)).not.toBeNull();
    expect(point(false)).toBeNull();
  });
});
