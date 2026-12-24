import { previewPixels } from "./draft-render";

const policy = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
const width = 1080;
const height = 720;

// Accept only the converter's already reconstructed static documents. This
// tripwire catches accidental use of a live package, not arbitrary raw HTML.
export function staticDesign(html: string) {
  if (
    html.length > 2_097_152 ||
    !html.startsWith('<!doctype html><html lang="en"><head>') ||
    !html.endsWith("</body></html>") ||
    /<(?:script|iframe|frame|object|embed|img|image|audio|video|source|link|base|form|foreignObject)\b/i.test(
      html,
    )
  ) {
    return null;
  }
  // The converter escapes quotes in labels. Check attribute names without
  // mistaking text such as "Option one = 20" for an event handler.
  for (const [tag] of html.matchAll(/<[^<>]*>/g)) {
    if (
      /\s(?:on[a-z]+|src|srcset|href|xlink:href|http-equiv|autofocus)\s*=/i.test(
        tag.replaceAll(/"[^"]*"/g, '""'),
      )
    ) {
      return null;
    }
  }
  return html.replace("<head>", `<head><meta http-equiv="Content-Security-Policy" content="${policy}">`);
}

function svgImage(html: string) {
  // Parse only the generated proposal, off-document. XML serialization
  // preserves inline SVG namespaces, HTML void elements and escaped text.
  const doc = new DOMParser().parseFromString(html, "text/html");
  const style = doc.querySelector("style");
  if (style) {
    style.textContent =
      ":where(html){height:100%}:where(body){min-height:100%}" +
      (style.textContent ?? "").replaceAll(":root", "html");
  }
  const markup = new XMLSerializer().serializeToString(doc.documentElement);
  // Rules targeting the charts (for example svg { margin: 10px }) must
  // not affect the SVG used as the viewport for the entire document.
  const box = `all:initial!important;display:block!important;width:${width}px!important;height:${height}px!important`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" style="${box}"><foreignObject width="100%" height="100%" style="${box}">${markup}</foreignObject></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

// No remote renderer, object URL, attached DOM, or source document. On
// browsers that cannot rasterize locally, stop before packaging a blank PNG.
export async function designPng(candidate: string): Promise<string> {
  const html = staticDesign(candidate);
  if (!html) throw new Error("Use a static template to generate the preview.");
  const failure = new Error(
    "Could not render the design locally. Try a different browser or rebuild the template.",
  );
  let timer: number | undefined;
  try {
    const image = new Image();
    image.src = svgImage(html);
    await Promise.race([
      image.decode(),
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(failure), 4000);
      }),
    ]);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw failure;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(image, 0, 0);
    const pixels = new Uint32Array(ctx.getImageData(0, 0, width, height).data.buffer);
    if (pixels.every((value) => value === pixels[0])) throw failure;
    const png = canvas.toDataURL("image/png");
    const prefix = "data:image/png;base64,";
    if (!png.startsWith(prefix)) throw failure;
    return previewPixels(png.slice(prefix.length));
  } catch {
    throw failure;
  } finally {
    if (timer !== undefined) window.clearTimeout(timer);
  }
}
