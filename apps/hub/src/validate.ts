// Checks that uploaded bytes are what their declared kind says. Nothing is decompressed:
// OOXML files are recognised from the ZIP central directory (entry names only), so a zip
// bomb costs no more than its compressed size, which the body limit already caps.

import { InvalidError, ITEM_MEDIA_TYPE, type ItemKind, normalizeItemTitle } from "@artifact-hub/core";
import { invalid, tooLarge } from "./errors.js";

export type Kind = ItemKind;

/** The media type stored with the blob. Never taken from the client. */
export const STORED_MEDIA_TYPE: Record<Kind, string> = ITEM_MEDIA_TYPE;

const REQUIRED_PART: Record<"docx" | "xlsx", string> = {
  docx: "word/document.xml",
  xlsx: "xl/workbook.xml",
};

const MAX_ZIP_ENTRIES = 50_000;

export class ZipError extends Error {}

/**
 * Lists entry names from a ZIP's central directory (ZIP64 aware). Throws ZipError for
 * anything malformed: missing local header at offset 0, no end-of-central-directory record,
 * multi-disk archives, or a directory that points outside the file.
 */
export function zipEntryNames(bytes: Uint8Array): string[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const len = bytes.byteLength;
  if (len < 22 || view.getUint32(0, true) !== 0x04034b50) throw new ZipError("not a ZIP file");

  // End of central directory: the last record whose comment length reaches exactly to EOF.
  let eocd = -1;
  for (let p = len - 22; p >= Math.max(0, len - 22 - 0xffff); p--) {
    if (view.getUint32(p, true) === 0x06054b50 && p + 22 + view.getUint16(p + 20, true) === len) {
      eocd = p;
      break;
    }
  }
  if (eocd < 0) throw new ZipError("no end of central directory record");

  const diskNo = view.getUint16(eocd + 4, true);
  const cdDisk = view.getUint16(eocd + 6, true);
  let count = view.getUint16(eocd + 10, true);
  let cdSize = view.getUint32(eocd + 12, true);
  let cdOffset = view.getUint32(eocd + 16, true);
  let cdEnd = eocd;

  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const loc = eocd - 20;
    if (loc < 0 || view.getUint32(loc, true) !== 0x07064b50) throw new ZipError("missing ZIP64 locator");
    const z64 = Number(view.getBigUint64(loc + 8, true));
    if (!Number.isSafeInteger(z64) || z64 < 0 || z64 + 56 > loc || view.getUint32(z64, true) !== 0x06064b50) {
      throw new ZipError("bad ZIP64 end of central directory");
    }
    if (view.getUint32(z64 + 16, true) !== 0 || view.getUint32(z64 + 20, true) !== 0) {
      throw new ZipError("multi-disk ZIP archives are not supported");
    }
    count = Number(view.getBigUint64(z64 + 32, true));
    cdSize = Number(view.getBigUint64(z64 + 40, true));
    cdOffset = Number(view.getBigUint64(z64 + 48, true));
    cdEnd = z64;
  } else if (diskNo !== 0 || cdDisk !== 0) {
    throw new ZipError("multi-disk ZIP archives are not supported");
  }

  if (!Number.isSafeInteger(count) || count > MAX_ZIP_ENTRIES) throw new ZipError("too many ZIP entries");
  if (!Number.isSafeInteger(cdOffset) || !Number.isSafeInteger(cdSize) || cdOffset + cdSize > cdEnd) {
    throw new ZipError("central directory lies outside the file");
  }

  const names: string[] = [];
  const decoder = new TextDecoder("utf-8");
  let p = cdOffset;
  const limit = cdOffset + cdSize;
  for (let i = 0; i < count; i++) {
    if (p + 46 > limit || view.getUint32(p, true) !== 0x02014b50)
      throw new ZipError("bad central directory entry");
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const next = p + 46 + nameLen + extraLen + commentLen;
    if (next > limit) throw new ZipError("central directory entry overruns the directory");
    names.push(decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen)));
    p = next;
  }
  return names;
}

/** Throws a 400 (or 413 for oversize HTML) unless `bytes` are a plausible file of `kind`. */
export function assertBytesMatchKind(kind: Kind, bytes: Uint8Array, opts: { maxHtmlBytes: number }): void {
  if (bytes.byteLength === 0) throw invalid("file is empty");
  switch (kind) {
    case "pdf": {
      const magic = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-
      if (bytes.byteLength < magic.length || magic.some((b, i) => bytes[i] !== b)) {
        throw invalid("kind pdf requires a file starting with %PDF-");
      }
      return;
    }
    case "docx":
    case "xlsx": {
      let names: string[];
      try {
        names = zipEntryNames(bytes);
      } catch (err) {
        throw invalid(`kind ${kind} requires an Office Open XML (ZIP) file: ${(err as Error).message}`);
      }
      if (!names.includes(REQUIRED_PART[kind])) {
        throw invalid(`kind ${kind} requires a ZIP containing ${REQUIRED_PART[kind]}`);
      }
      return;
    }
    case "html": {
      if (bytes.byteLength > opts.maxHtmlBytes) throw tooLarge("html");
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw invalid("kind html requires valid UTF-8");
      }
      return;
    }
  }
}

/** Titles are 1–200 characters (code points) after trimming. */
export function normalizeTitle(title: unknown): string {
  try {
    return normalizeItemTitle(title);
  } catch (err) {
    if (err instanceof InvalidError) throw invalid(err.message);
    throw err;
  }
}
