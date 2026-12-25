import { randomBytes } from "node:crypto";

// Prefixes accepted for identifiers issued before the switch to ULIDs.
export const ID_PREFIXES = {
  org: "org",
  user: "usr",
  agent: "agt",
  token: "tok",
  item: "itm",
  version: "ver",
  rendition: "rnd",
  grant: "gnt",
  engineRef: "eng",
  audit: "aud",
  blobPurge: "bpg",
  blobUpload: "bup",
  commentThread: "thr",
  comment: "cmt",
  viewerDocument: "vdc",
  slackPost: "spo",
  slackCommentMessage: "scm",
  slackDuplicateRedaction: "sdr",
  slackReplyClaim: "src",
  slackInboundMessage: "sim",
  slackPostClaim: "spc",
  workingCopy: "pwc",
  annotationState: "ast",
  artifactFile: "af",
  collection: "col",
  deviceCode: "dvc",
  approval: "apr",
  guestInvite: "gst",
} as const;

type LegacyIdKind = keyof typeof ID_PREFIXES;
export type IdKind = LegacyIdKind | "workingCopySession" | "templateSubmission";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const LEGACY_PREFIXES = new Set<string>(Object.values(ID_PREFIXES));

function encodeUlid(value: bigint): string {
  let result = "";
  for (let digit = 0; digit < 26; digit++) {
    result = ALPHABET[Number(value & 31n)] + result;
    value >>= 5n;
  }
  return result;
}

/** Reinterpret all 128 bits, including the UUID version and variant bits. */
export function uuidToUlid(uuid: string): string {
  return encodeUlid(BigInt(`0x${uuid.replaceAll("-", "")}`));
}

/** PostgreSQL accepts a 32-digit hexadecimal UUID with no separators. */
export function idToUuid(id: string): string | null {
  if (ULID.test(id)) {
    let value = 0n;
    for (const digit of id.toUpperCase()) value = (value << 5n) | BigInt(ALPHABET.indexOf(digit));
    return value.toString(16).padStart(32, "0");
  }
  if (UUID.test(id)) return id.toLowerCase();
  const separator = id.indexOf("_");
  const uuid = id.slice(separator + 1);
  return LEGACY_PREFIXES.has(id.slice(0, separator)) && UUID.test(uuid) ? uuid.toLowerCase() : null;
}

/** Accept canonical ULIDs and, where applicable, the old typed IDs. */
export function normalizeId(id: string, kind?: LegacyIdKind): string | null {
  if (ULID.test(id)) return id.toUpperCase();
  if (kind && !id.startsWith(`${ID_PREFIXES[kind]}_`)) return null;
  const uuid = idToUuid(id);
  return uuid === null ? null : uuidToUlid(uuid);
}

export function legacyId(kind: LegacyIdKind, id: string): string {
  const hex = idToUuid(id)?.replaceAll("-", "");
  if (!hex) throw new TypeError("invalid entity ID");
  const uuid = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join(
    "-",
  );
  return `${ID_PREFIXES[kind]}_${uuid}`;
}

const RANDOM_BITS = 80n;
let lastId = -1n;

/** Monotonic within a process, with a 48-bit timestamp and 80 bits of randomness. */
export function newId(_kind: IdKind): string {
  const time = BigInt(Date.now()) << RANDOM_BITS;
  lastId = time > lastId ? time | BigInt(`0x${randomBytes(10).toString("hex")}`) : lastId + 1n;
  return encodeUlid(lastId);
}
