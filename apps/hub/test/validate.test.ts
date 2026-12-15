import { connect, MemoryBlobStore } from "@artifact-hub/core";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { assertBytesMatchKind, ZipError, zipEntryNames } from "../src/validate.js";
import { baseEnv, DOCX_BYTES, makeZip, silentLog } from "./helpers.js";

describe("ZIP central directory reader", () => {
  it("lists entry names from the central directory", () => {
    expect(zipEntryNames(DOCX_BYTES)).toEqual(["[Content_Types].xml", "_rels/.rels", "word/document.xml"]);
  });

  it("finds the end record behind a trailing archive comment", () => {
    const zip = makeZip([{ name: "word/document.xml", data: new Uint8Array([1, 2]) }]);
    const comment = new TextEncoder().encode("PK\u0005\u0006 decoy inside the comment");
    const withComment = new Uint8Array(zip.byteLength + comment.byteLength);
    withComment.set(zip);
    withComment.set(comment, zip.byteLength);
    new DataView(withComment.buffer).setUint16(zip.byteLength - 2, comment.byteLength, true);
    expect(zipEntryNames(withComment)).toEqual(["word/document.xml"]);
  });

  it("rejects truncated archives and directories pointing outside the file", () => {
    expect(() => zipEntryNames(DOCX_BYTES.subarray(0, DOCX_BYTES.byteLength - 5))).toThrow(ZipError);
    const broken = new Uint8Array(DOCX_BYTES);
    new DataView(broken.buffer).setUint32(broken.byteLength - 6, 0x7fffffff, true); // central directory offset
    expect(() => zipEntryNames(broken)).toThrow(ZipError);
    const lying = new Uint8Array(DOCX_BYTES);
    new DataView(lying.buffer).setUint16(lying.byteLength - 12, 500, true); // entry count
    expect(() => zipEntryNames(lying)).toThrow(ZipError);
  });

  it("does not match the required part by substring", () => {
    const zip = makeZip([{ name: "xword/document.xml.bak", data: new Uint8Array([1]) }]);
    expect(() => assertBytesMatchKind("docx", zip, { maxHtmlBytes: 1000 })).toThrow(/word\/document\.xml/);
  });
});

describe("healthz", () => {
  it("returns 503 when the database is unreachable", async () => {
    const handle = connect("postgres://nobody:dummy@127.0.0.1:1/none", { max: 1 });
    try {
      const app = createApp({
        config: loadConfig(baseEnv()),
        db: handle.db,
        blobs: new MemoryBlobStore(),
        log: silentLog,
      });
      const res = await app.request("/healthz");
      expect(res.status).toBe(503);
      const body = (await res.json()) as { ok: boolean; version: string; git_sha: string };
      expect(body.ok).toBe(false);
      expect(body.version).toBe("0.0.0-dev");
      expect(body.git_sha).toBe("dev");
    } finally {
      await handle.close();
    }
  });
});
