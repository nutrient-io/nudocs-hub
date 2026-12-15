// Content security policies for both render modes. See docs/ARCHITECTURE.md "HTML artifacts".

export const SCRIPT_CDNS = ["https://cdnjs.cloudflare.com", "https://cdn.jsdelivr.net"] as const;

/** Prepended as a <meta> to an interactive artifact. Same policy as the spike's artifact meta. */
export const INTERACTIVE_ARTIFACT_CSP = [
  "default-src 'none'",
  `script-src 'unsafe-inline' ${SCRIPT_CDNS.join(" ")}`,
  "style-src 'unsafe-inline' https://fonts.googleapis.com",
  "font-src https://fonts.gstatic.com",
  "img-src data: blob:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  // No engine tested honours this directive (spike G1). Kept so results stay comparable.
  "webrtc 'block'",
].join("; ");

/** Prepended as a <meta> to a static artifact. No external hosts at all. */
export const STATIC_ARTIFACT_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "font-src data:",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

/** Interactive shim response header, minus frame-ancestors (appended per app origin). */
export function interactiveShimCsp(appOrigin: string, o: { frameSrc?: string } = {}): string {
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' ${SCRIPT_CDNS.join(" ")}`,
    "style-src 'unsafe-inline' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    "img-src data: blob:",
    "connect-src 'none'",
    `frame-src ${o.frameSrc ?? "'self'"}`,
    "form-action 'none'",
    "base-uri 'none'",
    "webrtc 'block'",
    `frame-ancestors ${appOrigin}`,
  ].join("; ");
}

/**
 * Static shim response header. Only exact hashes are allowed because this policy is
 * inherited by the srcdoc frame.
 */
export function staticShimCsp(
  appOrigin: string,
  scriptHash: string,
  o: { frameSrc?: string; commentScriptHash?: string } = {},
): string {
  return [
    "default-src 'none'",
    `script-src '${scriptHash}'${o.commentScriptHash ? ` '${o.commentScriptHash}'` : ""}`,
    "style-src 'unsafe-inline'",
    "img-src data:",
    "font-src data:",
    "connect-src 'none'",
    `frame-src ${o.frameSrc ?? "'self'"}`,
    "form-action 'none'",
    "base-uri 'none'",
    `frame-ancestors ${appOrigin}`,
  ].join("; ");
}
