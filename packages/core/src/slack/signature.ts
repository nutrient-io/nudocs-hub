// Slack request signatures. Slack signs every request it sends to the app with the
// signing secret: `X-Slack-Signature: v0=<hex HMAC-SHA256 of "v0:<timestamp>:<raw body>">` and
// `X-Slack-Request-Timestamp: <unix seconds>`. A request is accepted only when the timestamp is
// within five minutes of this machine's clock and the signature matches in constant time.
//
// The secret is held in a private field and never returned, logged or put in an error; `check`
// answers with a reason code only. `signSlackRequest` exists for tests and the fake Slack.

import { createHmac, timingSafeEqual } from "node:crypto";

/** Slack's recommended window for the request timestamp, in seconds. */
export const SLACK_SIGNATURE_MAX_AGE_SECONDS = 300;

/** Why a request was refused. None of these carries a header value or the secret. */
export type SlackSignatureFailure =
  | "missing_headers"
  | "bad_timestamp"
  | "stale_timestamp"
  | "bad_signature_format"
  | "signature_mismatch";

export type SlackSignatureResult = { ok: true } | { ok: false; reason: SlackSignatureFailure };

function hmacHex(secret: string, timestamp: string, body: Uint8Array): string {
  const h = createHmac("sha256", secret);
  h.update(`v0:${timestamp}:`);
  h.update(body);
  return h.digest("hex");
}

/** The two headers Slack would send for this body at this time. Tests and the fake Slack only. */
export function signSlackRequest(
  secret: string,
  body: string | Uint8Array,
  timestampSeconds: number = Math.floor(Date.now() / 1000),
): { "X-Slack-Signature": string; "X-Slack-Request-Timestamp": string } {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const ts = String(timestampSeconds);
  return { "X-Slack-Signature": `v0=${hmacHex(secret, ts, bytes)}`, "X-Slack-Request-Timestamp": ts };
}

export class SlackSignatureVerifier {
  readonly #secret: string;
  readonly #now: () => number;

  /** `now` returns milliseconds (test seam). */
  constructor(secret: string, opts: { now?: () => number } = {}) {
    if (!secret) throw new Error("a Slack signing secret is required");
    this.#secret = secret;
    this.#now = opts.now ?? Date.now;
  }

  /** Checks one request's headers against its raw body. The body must be the exact bytes received. */
  check(
    headers: { signature: string | null; timestamp: string | null },
    body: Uint8Array,
  ): SlackSignatureResult {
    const { signature, timestamp } = headers;
    if (!signature || !timestamp) return { ok: false, reason: "missing_headers" };
    if (!/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: "bad_timestamp" };
    const ageSeconds = Math.abs(this.#now() / 1000 - Number(timestamp));
    if (ageSeconds > SLACK_SIGNATURE_MAX_AGE_SECONDS) return { ok: false, reason: "stale_timestamp" };
    const m = /^v0=([0-9a-f]{64})$/.exec(signature);
    if (!m) return { ok: false, reason: "bad_signature_format" };
    const expected = Buffer.from(hmacHex(this.#secret, timestamp, body), "hex");
    const given = Buffer.from(m[1] as string, "hex");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return { ok: false, reason: "signature_mismatch" };
    }
    return { ok: true };
  }

  /** Whether `text` contains the secret (for tests and redaction). */
  contains(text: string): boolean {
    return text.includes(this.#secret);
  }
}
