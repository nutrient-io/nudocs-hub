// Release images set APP_VERSION. Keep arbitrary development labels out of HTTP headers.
export function hubUserAgent(version = process.env.APP_VERSION): string {
  return `nudocs-hub/${version && /^[a-zA-Z0-9.+-]{1,64}$/.test(version) ? version : "0.0.0-dev"}`;
}
