import type { DraftFields } from "./draft";

const ink = "#103d41";
const paper = "#faf8f1";
const mint = "#ddf2e6";
const accent = "#147568";

function escapeText(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function chart(fields: DraftFields) {
  const { layout, inputs } = fields;
  const total = inputs.reduce((sum, row) => sum + row.value, 0);
  const max = Math.max(...inputs.map((row) => row.value));
  const limit = Math.min(1000, Math.max(10, max * 2));
  const caption = layout === "controls" ? "Current total" : "Selected total";
  return { total, limit, caption };
}

function options(fields: DraftFields) {
  const { limit } = chart(fields);
  const rows = fields.inputs
    .map(({ label, value }) => {
      const name = `<span>${escapeText(label)}</span>`;
      if (fields.layout === "controls") {
        return `<label><input type="range" min="0" max="${limit}" value="${value}">${name}<b aria-hidden="true">${value}</b></label>`;
      }
      const select = `<input type="checkbox" checked value="${value}">${name}`;
      if (fields.layout === "table") {
        return `<tr><th scope="row"><label>${select}</label></th><td>${value}</td></tr>`;
      }
      return `<label>${select}<b>${value}</b></label>`;
    })
    .join("\n");
  if (fields.layout === "table") {
    return `<table aria-label="Options"><thead><tr><th scope="col">Include</th><th scope="col">Estimate</th></tr></thead><tbody>
${rows}
</tbody></table>`;
  }
  return `<div class="${fields.layout}">
${rows}
</div>`;
}

export function renderExample(fields: DraftFields) {
  const { total, caption } = chart(fields);
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeText(fields.title)}</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:${paper};color:${ink};font:17px/1.5 system-ui,sans-serif;overflow-wrap:anywhere}
main{max-width:760px;margin:auto;padding:clamp(20px,5vw,48px)}
header{display:flex;align-items:center;justify-content:space-between;gap:12px}
small{letter-spacing:.08em;text-transform:uppercase;font-weight:700;font-size:12px}
button{color:inherit;font:inherit;border:1px solid;border-radius:8px;background:none;padding:8px 18px;cursor:pointer}
h1{font-size:clamp(32px,6vw,52px);letter-spacing:-.04em;line-height:1.07;margin:.55em 0 .2em}
p{margin:0 0 22px;white-space:pre-wrap}
section{padding:18px 22px;border-radius:14px;background:${mint};display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:18px}
output{font-size:clamp(26px,5vw,42px);font-weight:740}
label{display:flex;align-items:center;gap:12px;cursor:pointer;padding:14px 0}
input{margin:0;accent-color:${accent};cursor:pointer}
input[type=checkbox]{flex:none;width:22px;height:22px}
input:not(:checked)[type=checkbox]+span{text-decoration:line-through}
b,td,output{font-variant-numeric:tabular-nums}
table{border-collapse:collapse;table-layout:fixed;width:100%}
td,th{border-bottom:1px solid #ccd8d3;text-align:left;font-weight:500}
thead th{padding:8px 0;font-size:14px}
td,thead th:last-child{width:30%;text-align:right;font-weight:bold}
.summary{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(180px,100%),1fr));gap:12px}
.summary label{padding:18px;display:grid;grid-template-columns:auto 1fr;background:white;border:1px solid #ccd8d3;border-radius:12px}
.summary b{grid-column:1/-1;font-size:36px}
.controls label{display:grid;grid-template-columns:1fr auto;border-bottom:1px solid #ccd8d3}
.controls input{grid-column:1/-1;grid-row:2;min-width:0;width:100%;height:32px}
:focus-visible{outline:3px solid #993c11;outline-offset:4px}
</style>
<main data-layout="${fields.layout}">
<header><small>Fictional estimates</small><button type="button">Reset</button></header>
<h1>${escapeText(fields.title)}</h1>
<p>${escapeText(fields.goal)}</p>
<section aria-label="Estimate"><strong>${caption}</strong><output aria-label="${caption}">${total}</output></section>
${options(fields)}
</main>
<script>
const options = document.querySelectorAll("input");
function update() {
  let total = 0;
  for (const option of options) {
    if (option.type === "range") option.closest("label").querySelector("b").textContent = option.value;
    if (option.type === "range" || option.checked) total += Number(option.value);
  }
  document.querySelector("output").textContent = String(total);
}
for (const option of options) option.addEventListener("input", update);
document.querySelector("button").addEventListener("click", () => {
  for (const option of options) {
    if (option.type === "range") option.value = option.defaultValue;
    else option.checked = true;
  }
  update();
});
</script>
</html>
`;
}

export function restoreStructure(html: string): Pick<DraftFields, "layout" | "inputs"> {
  const layout = /<main data-layout="(\w+)">/.exec(html)?.[1];
  if (layout !== "table" && layout !== "summary" && layout !== "controls")
    throw new Error("Unexpected layout");
  const rows = /<label><input [^<>]{1,90}value="(\d{1,4})"><span>([^<]{1,200})<\/span>/g;
  return {
    layout,
    inputs: Array.from(html.matchAll(rows), ([, value, label]) => ({
      label: (label ?? "").replaceAll("&amp;", "&"),
      value: Number(value),
    })),
  };
}

// Keep text at its intended size. Canvas fillText with a maxWidth would
// silently squeeze long labels into a single line.
function wrap(ctx: CanvasRenderingContext2D, value: string, width: number) {
  const lines: string[] = [];
  let line = "";
  for (const char of value.trim()) {
    if (line && ctx.measureText(line + char).width > width) {
      const space = line.lastIndexOf(" ");
      const split = space > 0 ? space : line.length;
      lines.push(line.slice(0, split));
      line = line.slice(split).trimStart();
    }
    line += char;
  }
  if (line.trim()) lines.push(line);
  return lines;
}

// Draw the proposed preview directly from the same starting estimates.
// This never loads the input file, a screenshot service, an iframe or a font.
export function renderPreview(fields: DraftFields) {
  const { total, limit, caption } = chart(fields);
  const cards = fields.layout === "summary";
  const canvas = document.createElement("canvas");
  canvas.width = 1080;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Allow canvas in this tab to generate the preview image.");

  ctx.font = "bold 58px system-ui";
  const title = wrap(ctx, fields.title, 960);
  const extraTitle = 68 * (title.length - 1);
  ctx.font = "bold 30px system-ui";
  const labels = fields.inputs.map((input) => wrap(ctx, input.label, cards ? 430 : 800));
  const extraLabel = 38 * (Math.max(...labels.map((lines) => lines.length)) - 1);
  const stride = (cards ? 146 : 98) + extraLabel;
  const rows = cards ? Math.ceil(fields.inputs.length / 2) : fields.inputs.length;
  canvas.height = 340 + extraTitle + rows * stride;
  ctx.fillStyle = paper;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = ink;
  ctx.font = "bold 22px system-ui";
  ctx.fillText("FICTIONAL ESTIMATES", 60, 60);
  ctx.font = "bold 58px system-ui";
  title.forEach((text, line) => {
    ctx.fillText(text, 60, 148 + line * 68);
  });
  ctx.translate(0, extraTitle);
  ctx.fillStyle = mint;
  ctx.fillRect(60, 188, 960, 100);
  ctx.fillStyle = ink;
  ctx.font = "bold 30px system-ui";
  ctx.fillText(caption, 88, 248);
  ctx.font = "bold 52px system-ui";
  ctx.textAlign = "right";
  ctx.fillText(String(total), 992, 256);
  fields.inputs.forEach(({ value }, index) => {
    const y = cards ? 358 + stride * Math.floor(index / 2) : 355 + stride * index;
    const x = cards ? 80 + 490 * (index % 2) : 60;
    if (cards) {
      ctx.fillStyle = "#fff";
      ctx.fillRect(x - 20, y - 42, 470, 130 + extraLabel);
    }
    ctx.fillStyle = ink;
    ctx.font = "bold 30px system-ui";
    ctx.textAlign = "left";
    labels[index]?.forEach((text, line) => {
      ctx.fillText(text, x, y + line * 38);
    });
    const bottom = y + extraLabel;
    ctx.textAlign = cards ? "left" : "right";
    if (cards) ctx.font = "bold 46px system-ui";
    ctx.fillText(String(value), cards ? x : 1020, cards ? bottom + 62 : y);
    if (!cards) {
      ctx.fillStyle = "#ccd8d3";
      ctx.fillRect(60, bottom + 20, 960, 3);
    }
    if (fields.layout === "controls") {
      ctx.fillStyle = accent;
      ctx.fillRect(60, bottom + 18, (value / limit) * 960, 7);
      ctx.beginPath();
      ctx.arc(60 + (value / limit) * 960, bottom + 21, 12, 0, Math.PI * 2);
      ctx.fill();
    }
  });
  const result = canvas.toDataURL("image/png");
  if (!result.startsWith("data:image/png;base64,")) throw new Error("Could not create the preview image.");
  return previewPixels(result.slice("data:image/png;base64,".length));
}

// WebKit includes EXIF even on a fresh canvas. Keep the pixel data and
// required palette/transparency chunks intact, including each chunk's CRC.
// This function receives only the browser's own canvas output.
export function previewPixels(encoded: string) {
  const png = atob(encoded);
  const header = png.slice(0, 8);
  const parts = [header];
  const keep = new Set(["IHDR", "PLTE", "tRNS", "IDAT", "IEND"]);
  for (let offset = 8; offset + 12 <= png.length; ) {
    let length = 0;
    for (let i = 0; i < 4; i++) length = length * 256 + png.charCodeAt(offset + i);
    const end = offset + length + 12;
    if (end > png.length) break;
    const type = png.slice(offset + 4, offset + 8);
    if (keep.has(type)) parts.push(png.slice(offset, end));
    if (type === "IEND" && end === png.length) return btoa(parts.join(""));
    offset = end;
  }
  throw new Error("Could not read the generated preview image.");
}
