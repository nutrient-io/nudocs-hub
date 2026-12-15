// One content origin per artifact. The template holds a single `{label}` placeholder in
// the leftmost host label, e.g. `http://{label}.hubcontent.localhost:3000` or
// `https://{label}.<content domain>`.

export class ContentOriginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContentOriginError";
  }
}

const PLACEHOLDER = "{label}";

/** Canonical ULIDs get a leading letter for the isolated content host. */
export function contentLabelFor(itemId: string): string {
  if (/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i.test(itemId)) return `i${itemId.toLowerCase()}`;
  const label = itemId.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (label.length === 0 || label.length > 63) {
    throw new ContentOriginError(`content label must be 1-63 characters, got ${label.length}`);
  }
  if (!/^[a-z]/.test(label)) throw new ContentOriginError("content label must start with a letter");
  return label;
}

interface ParsedTemplate {
  scheme: "http:" | "https:";
  suffix: string; // host after "{label}", starting with "."
  port: string; // "" for the scheme default
}

function parseTemplate(template: string): ParsedTemplate {
  const m = /^(https?):\/\/\{label\}(\.[a-z0-9.-]+?)(?::(\d{1,5}))?$/.exec(template);
  if (!m || template.split(PLACEHOLDER).length !== 2) {
    throw new ContentOriginError(
      "content origin template must look like http(s)://{label}.<domain>[:port] with no path",
    );
  }
  const scheme = `${m[1]}:` as "http:" | "https:";
  const suffix = m[2] ?? "";
  let port = m[3] ?? "";
  if ((scheme === "http:" && port === "80") || (scheme === "https:" && port === "443")) port = "";
  if (suffix.includes("..") || suffix.endsWith(".")) throw new ContentOriginError("bad template domain");
  return { scheme, suffix, port };
}

export function contentOriginFor(template: string, itemId: string): string {
  const t = parseTemplate(template);
  const origin = `${t.scheme}//${contentLabelFor(itemId)}${t.suffix}${t.port ? `:${t.port}` : ""}`;
  return new URL(origin).origin;
}

/**
 * The label for a request's Host header, or null when the host is not a content host for
 * this template (wrong domain, wrong port, nested subdomain, bad label).
 */
export function parseContentHost(host: string, template: string): string | null {
  const t = parseTemplate(template);
  const h = host.toLowerCase();
  const expectedPort = t.port;
  let name = h;
  let port = "";
  const colon = h.lastIndexOf(":");
  if (colon !== -1) {
    name = h.slice(0, colon);
    port = h.slice(colon + 1);
  }
  if ((t.scheme === "http:" && port === "80") || (t.scheme === "https:" && port === "443")) port = "";
  if (port !== expectedPort) return null;
  if (!name.endsWith(t.suffix)) return null;
  const label = name.slice(0, name.length - t.suffix.length);
  if (!/^[a-z][a-z0-9]{0,62}$/.test(label)) return null;
  return label;
}
