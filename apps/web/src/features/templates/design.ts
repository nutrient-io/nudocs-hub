import { parseHtml } from "@artifact-hub/sandbox/parse-html";
import { designCss } from "./design-css";
import { designPng } from "./design-image";
import { designRuntime, isDesignRuntime } from "./design-runtime";
import { buildTemplate, type DraftFields, publicValueError, type TemplateFiles } from "./draft";

type Node = ReturnType<typeof parseHtml>["childNodes"][number];
type Element = Extract<Node, { tagName: string }>;
type Kind =
  | "text"
  | "control"
  | "number"
  | "width"
  | "height"
  | "percent"
  | "points"
  | "style-width"
  | "style-height";
export type Variable = {
  name: string;
  kind: Kind;
  original: string;
  value: string;
  linked?: number;
  range?: { min?: number; max?: number; step: number | "any" };
};
export type Design = {
  validate: typeof designError;
  valueAt: typeof valueAt;
  losses: string[];
  geometry: string[];
  variables: Variable[];
  original: string;
  render: (variables: Variable[], title: string) => string;
  removed: { elements: number; attributes: number; styles: number; scripts: number };
};

const tags = new Set(
  (
    "body main article section header footer aside nav div span h1 h2 h3 h4 h5 h6 p strong b em i small " +
    "ol ul li dl dt dd blockquote table thead tbody tfoot tr th td caption colgroup col br hr label output button " +
    "input details summary figure figcaption pre code time abbr mark sub sup a progress meter"
  ).split(" "),
);
const svgTags = new Set("svg g rect circle line polyline polygon text tspan".split(" "));
const omit = new Set(
  "style script template noscript iframe embed object link base img picture audio video canvas textarea select".split(
    " ",
  ),
);
const numeric = /^-?(?:\d{1,6}(?:\.\d{1,5})?|\.\d{1,5})$/;
const namePattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const escapeHtml = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const attr = (element: Element, key: string) =>
  element.attrs.find((a) => !a.namespace && a.name === key)?.value;
const text = (element: Element) => element.childNodes.map((n) => ("value" in n ? n.value : "")).join("");
const control = (node: Element) =>
  node.tagName === "input" && ["range", "number"].includes(attr(node, "type") ?? "");
const symbolOnly = (value: string) => /^[%$€£·:—–+\-/,| ]+$/.test(value.trim());
const limits = ({ min, max, step }: NonNullable<Variable["range"]>) =>
  [min !== undefined && `min ${min}`, max !== undefined && `max ${max}`, `step ${step}`]
    .filter(Boolean)
    .join(", ");
const rawValue = (v: Variable) => v.value.trim();
const valueAt = (variables: Variable[], index: number) => {
  const v = variables[index];
  if (!v) return "";
  if (v.linked === undefined) return rawValue(v);
  // Match valueAsNumber in the exported runtime and on subsequent edits.
  const raw = rawValue(variables[v.linked] ?? v);
  if (!numeric.test(raw)) return raw;
  const n = Number(raw);
  if (v.kind === "percent") return String(Math.min(100, Math.max(0, n)));
  if (v.kind === "width" || v.kind === "height") return String(Math.max(0, n));
  return String(n);
};

export function designError(variables: Variable[]): string | null {
  const used = new Set<string>();
  for (const [i, v] of variables.entries()) {
    if (!namePattern.test(v.name) || v.name.length > 48 || used.has(v.name) || publicValueError(v.name))
      return `Give field ${i + 1} a unique name using lowercase letters, digits and single hyphens.`;
    used.add(v.name);
    if (v.linked !== undefined) {
      if (
        !["number", "width", "height", "percent"].includes(v.kind) ||
        variables[v.linked]?.kind !== "control"
      )
        return "Choose an existing control.";
      continue;
    }
    const value = rawValue(v);
    if (v.range) {
      const { min, max, step } = v.range;
      const n = Number(value);
      const k = step === "any" || min === undefined ? 0 : (n - min) / step;
      if (
        !numeric.test(value) ||
        (min !== undefined && n < min) ||
        (max !== undefined && n > max) ||
        Math.abs(k - Math.round(k)) > 1e-7
      )
        return `Check ${v.name}. Use a number with ${limits(v.range)}.`;
    } else if (v.kind === "text") {
      if (symbolOnly(value) || publicValueError(value))
        return `Check ${v.name}. Use short fictional text without links or code.`;
    } else if (v.kind === "points") {
      const coordinates = value.split(/[\s,]+/);
      if (
        coordinates.length < 4 ||
        coordinates.length > 256 ||
        coordinates.length % 2 ||
        !coordinates.every((n) => numeric.test(n))
      )
        return `Enter x,y pairs for ${v.name}.`;
    } else if (
      !numeric.test(value) ||
      Number(value) < 0 ||
      Number(value) > (v.kind.startsWith("style-") || v.kind === "percent" ? 100 : 999999)
    ) {
      return `Check ${v.name}. Use a nonnegative number${v.kind.startsWith("style-") || v.kind === "percent" ? " up to 100" : ""}.`;
    }
  }
  return null;
}

// No browser DOM, original script, resource URL, or input markup is reused.
// Build both views from the same allowlisted tree. Only a local rendering
// uses source text. The public renderer always requires replacement values.
export function convertDesign(html: string, restoring = false): Design {
  if (new TextEncoder().encode(html).length > 512 * 1024)
    throw new Error("Use a design up to 512 KiB or choose the fictional rebuild.");
  const document = parseHtml(html, { scriptingEnabled: false });
  const removed = { elements: 0, attributes: 0, styles: 0, scripts: 0 };
  const classes = new Map<string, string>();
  const ids = new Map<string, string>();
  const variables: Variable[] = [];
  const styles: string[] = [];
  const inputs = new Map<Element, number>();
  const bindings = new Map<string, number>();
  const counts: Partial<Record<Kind, number>> = {};
  const collect = (kind: Kind, original: string, proposed: string) => {
    if (variables.length >= 120)
      throw new Error("This design needs more than 120 fields. Simplify it or use the fictional rebuild.");
    const n = (counts[kind] ?? 0) + 1;
    counts[kind] = n;
    variables.push({ name: `${kind}-${n}`, kind, original, value: restoring ? original : proposed });
    return variables.length - 1;
  };
  const root = document.childNodes.find((n): n is Element => "tagName" in n && n.tagName === "html");
  const body = root?.childNodes.find((n): n is Element => "tagName" in n && n.tagName === "body");
  if (!root || !body) throw new Error("No HTML body to convert.");
  const stored = restoring ? attr(body, "data-nd-fields")?.split(" ") : undefined;
  let nodes = 0;
  const losses = new Set<string>();
  const geometry = new Set<string>();
  const noteCss = (result: ReturnType<typeof designCss>, inline = false) => {
    for (const part of result.css.split(/[;{}]/)) {
      if (!/^[a-z0-9-]+:.*\d/.test(part) || (inline && /^(width|height):\d+(?:\.\d+)?%$/.test(part)))
        continue;
      geometry.add(`CSS · ${part}`);
    }
    removed.styles += result.removed;
    for (const key of result.losses ?? []) losses.add(`CSS · ${key}`);
  };
  function inspectNonvisual(node: Element) {
    const tag = node.tagName;
    if (tag === "style") {
      const media = attr(node, "media")?.trim();
      if (media && media !== "all" && media !== "screen") {
        if (
          /^(?:screen\s+and\s*)?\(\s*(?:min|max)-(?:width|height)\s*:\s*\d+(?:px|em|rem)\s*\)$/i.test(media)
        )
          styles.push(`@media ${media}{${text(node)}}`);
        else {
          removed.styles++;
          losses.add("Conditional stylesheet");
        }
      } else styles.push(text(node));
    } else if (tag === "script" && !isDesignRuntime(text(node))) {
      removed.scripts++;
      losses.add("Source scripts and embedded data");
    }
  }
  // Unwrap or discard before assigning keys. Adjacent text separated by
  // a removed node must stay one field when a returned draft is re-opened.
  function normalize(element: Element, depth: number, svg: boolean) {
    if (depth > 60) throw new Error("Simplify nested sections or use the fictional rebuild.");
    const kept: Element["childNodes"] = [];
    function append(child: Element["childNodes"][number]) {
      if ("value" in child) {
        const previous = kept.at(-1);
        if (previous && "value" in previous) {
          previous.value += child.value;
          return;
        }
      }
      kept.push(child);
    }
    for (const node of element.childNodes) {
      if (++nodes > 3000)
        throw new Error("This layout is too complex. Simplify it or use the fictional rebuild.");
      if ("value" in node) {
        append(node);
        continue;
      }
      if (!("tagName" in node)) continue;
      const tag = node.tagName;
      if (tag === "script" || tag === "style") {
        inspectNonvisual(node);
        continue;
      }
      const graphic = svg || tag === "svg";
      if (
        omit.has(tag) ||
        attr(node, "hidden") !== undefined ||
        (tag === "input" && !control(node) && attr(node, "type") !== "checkbox") ||
        (graphic && !svgTags.has(tag)) ||
        (tag === "button" &&
          attr(node, "data-nd-reset") === undefined &&
          !/^reset\b/i.test(text(node).trim()))
      ) {
        removed.elements++;
        losses.add(
          omit.has(tag) || ["button", "input", "path", "image", "use", "foreignObject"].includes(tag)
            ? tag
            : "Hidden or unsupported element",
        );
        continue;
      }
      normalize(node, depth + 1, graphic);
      // Reset is rendered with a fixed label. Descendants that will never
      // render must not reserve selectors or input slots in the saved file.
      if (tag === "button") node.childNodes = [];
      if (!graphic && !tags.has(tag)) {
        removed.elements++;
        losses.add(["form", "u", "fieldset", "legend"].includes(tag) ? tag : "Unsupported wrapper");
        for (const child of node.childNodes) append(child);
      } else append(node);
    }
    element.childNodes = kept;
  }
  const head = root.childNodes.find((n): n is Element => "tagName" in n && n.tagName === "head");
  for (const n of head?.childNodes ?? []) if ("tagName" in n) inspectNonvisual(n);
  normalize(body, 0, false);
  function scan(element: Element) {
    for (const token of (attr(element, "class") ?? "").split(/\s+/)) {
      if (token && !classes.has(token)) classes.set(token, `c${classes.size + 1}`);
    }
    const id = attr(element, "id");
    if (id && !ids.has(id)) ids.set(id, `i${ids.size + 1}`);
    if (control(element)) {
      const bound = (name: string) => {
        const value = attr(element, name);
        if (value === undefined) return undefined;
        if (!numeric.test(value)) throw new Error("Use finite numeric limits and steps for controls.");
        return Number(value);
      };
      const slider = attr(element, "type") === "range";
      const min = bound("min") ?? (slider ? 0 : undefined);
      const max = bound("max") ?? (slider ? 100 : undefined);
      const step = attr(element, "step") === "any" ? "any" : (bound("step") ?? 1);
      if ((min !== undefined && max !== undefined && max < min) || (step !== "any" && step <= 0))
        throw new Error("Check the minimum, maximum and step of each input.");
      const fraction = (35 + ((inputs.size * 17) % 55)) / 100;
      const stride = step === "any" ? 0.00001 : step;
      const proposed =
        min !== undefined && max !== undefined
          ? min + Math.round(Math.floor((max - min) / stride) * fraction) * stride
          : (min ?? Math.min(max ?? 35, 35));
      const index = collect("control", attr(element, "value") ?? "", String(Number(proposed.toFixed(5))));
      const variable = variables[index];
      const range: NonNullable<Variable["range"]> = { min, max, step };
      if (variable) variable.range = range;
      geometry.add(`Control ${index + 1} · ${limits(range)}`);
      inputs.set(element, index);
      const binding = attr(element, "data-nd-input");
      if (binding) {
        if (bindings.has(binding))
          throw new Error("Duplicate control binding. Give each control a different name.");
        bindings.set(binding, index);
      }
    }
    for (const n of element.childNodes) if ("tagName" in n) scan(n);
  }
  scan(body);
  const names = { classes, ids };
  const sheet = designCss(styles.join("\n"), names);
  noteCss(sheet);
  if (sheet.css.includes("<")) throw new Error("Unsupported stylesheet. Remove markup in CSS.");
  type Part = string | ((values: Variable[] | null) => string);
  const parts: Part[] = [];
  const numberAt = (values: Variable[] | null, index: number) => {
    const v = values ? valueAt(values, index) : (variables[index]?.original ?? "");
    return numeric.test(v) ? Number(v) : 0;
  };
  function bind(
    element: Element,
    kind: "width" | "height" | "percent" | "number",
    original: string,
    proposed: string,
  ) {
    const key = kind === "number" ? "text" : kind;
    const index = collect(kind, original, proposed);
    const name = attr(element, `data-nd-${key}`);
    const match = name ? bindings.get(name) : undefined;
    if (name && match === undefined) {
      removed.attributes++;
      losses.add("Unmatched control binding");
    }
    const v = variables[index];
    if (v) v.linked = match;
    parts.push((values) => {
      const linked = values?.[index]?.linked;
      const target = linked === undefined ? undefined : values?.[linked];
      return target ? ` data-nd-${key}="${escapeHtml(target.name)}"` : "";
    });
    return index;
  }
  function content(raw: string, tag: string) {
    if (!raw.trim()) {
      if (parts.at(-1) !== " ") parts.push(" ");
      return;
    }
    if (symbolOnly(raw)) {
      parts.push(escapeHtml(raw));
      return;
    }
    const n = (counts.text ?? 0) + 1;
    const choices: Record<string, string> = {
      h1: "Compare two plans",
      h2: "Scenario overview",
      p: "Use these fictional estimates to explore a different plan.",
      summary: "How this example works",
      th: `Measure ${n}`,
      td: `Sample ${n}`,
    };
    const index = collect("text", raw.trim(), choices[tag] ?? `Sample ${n}`);
    if (/^\s/.test(raw)) parts.push(" ");
    parts.push((values) => escapeHtml(values ? valueAt(values, index) : raw.trim()));
    if (/\s$/.test(raw)) parts.push(" ");
  }
  function renderNode(node: Node, inSvg = false, parentTag = "") {
    if ("value" in node) {
      content(node.value, parentTag);
      return;
    }
    if (!("tagName" in node)) return;
    const tag = node.tagName;
    const svg = inSvg || tag === "svg";
    const type = attr(node, "type");
    const targetTag = tag;
    let barHeight: number | undefined;
    const bound = (key: string) => bindings.has(attr(node, `data-nd-${key}`) ?? "");
    const percent = tag === "div" && bound("percent");
    // The runtime writes linked dimensions even when the source supplied
    // no placeholder. Materialize them before building the static views.
    if (percent && attr(node, "style") === undefined) node.attrs.push({ name: "style", value: "" });
    if (tag === "rect" && svg) {
      for (const key of ["width", "height"]) {
        if (bound(key) && attr(node, key) === undefined) node.attrs.push({ name: key, value: "0" });
      }
      // Only a pre-bound vertical bar implies a fixed baseline at y=0.
      // Inferring it for ordinary rectangles could expose the old height.
      if (!restoring && bound("height") && attr(node, "y") === undefined)
        node.attrs.push({ name: "y", value: "0" });
    }
    parts.push(`<${targetTag}`);
    if (tag === "body")
      parts.push((values) =>
        values ? ` data-nd-fields="${escapeHtml(values.map((v) => v.name).join(" "))}"` : "",
      );
    const put = (key: string, value: string) => parts.push(` ${key}="${escapeHtml(value)}"`);
    for (const a of node.attrs) {
      const { name, value } = a;
      if (a.namespace) {
        removed.attributes++;
        continue;
      }
      if (name === "id" && ids.has(value)) put(name, ids.get(value) ?? "");
      else if (name === "class")
        put(
          name,
          value
            .split(/\s+/)
            .map((k) => classes.get(k))
            .filter(Boolean)
            .join(" "),
        );
      else if (name === "for" && (tag === "label" || tag === "output") && ids.has(value))
        put(name, ids.get(value) ?? "");
      else if (name === "style") {
        const result = designCss(value, names, true);
        // Preserve declaration order when reopening. It determines which
        // variable belongs to which dimension, including manual bindings.
        if (percent && !restoring) {
          const declarations = result.css.split(";").filter(Boolean);
          const width = declarations.findLast((d) => d.startsWith("width:")) ?? "";
          const initial = /^width:\d+(?:\.\d+)?%$/.test(width) ? width : "width:0%";
          result.css = [...declarations.filter((d) => !d.startsWith("width:")), initial].join(";");
        }
        noteCss(result, true);
        const declarations = result.css.split(";").map((declaration) => {
          const dimension = /^(width|height):(\d+(?:\.\d+)?)%$/.exec(declaration);
          if (!dimension?.[2]) return () => declaration;
          const index =
            dimension[1] === "width" && tag === "div"
              ? bind(node, "percent", dimension[2], "50")
              : collect(dimension[1] === "height" ? "style-height" : "style-width", dimension[2], "50");
          return (values: Variable[] | null) => `${dimension[1]}:${numberAt(values, index)}%`;
        });
        if (result.css)
          parts.push((values) => ` style="${escapeHtml(declarations.map((f) => f(values)).join(";"))}"`);
      } else if (name === "aria-label") {
        const index = collect("text", value, "Example label");
        parts.push((values) => ` aria-label="${escapeHtml(values ? valueAt(values, index) : value)}"`);
      } else if (name === "aria-hidden" && value === "true") put(name, "true");
      else if (tag === "details" && name === "open") put(name, "");
      else if (/^(?:colspan|rowspan)$/.test(name) && /^\d{1,2}$/.test(value)) put(name, value);
      else if (name === "scope" && /^(?:col|row)$/.test(value)) put(name, value);
      else if (
        svg &&
        name === "viewBox" &&
        value.trim().split(/[\s,]+/).length === 4 &&
        value
          .trim()
          .split(/[\s,]+/)
          .every((n) => numeric.test(n))
      ) {
        put("viewBox", value);
        geometry.add(`SVG viewBox ${value}`);
      } else if (
        svg &&
        /^(?:fill|stroke)$/.test(name) &&
        /^(?:#[0-9a-f]{3,8}|none|currentColor|white|black|transparent|red|blue|green|orange|gray)$/i.test(
          value,
        )
      )
        put(name, value);
      else if (
        svg &&
        /^(?:x|y|x1|x2|y1|y2|rx|ry|cx|cy|r|width|height|stroke-width|opacity|font-size)$/.test(name) &&
        numeric.test(value)
      ) {
        if (tag === "rect" && (name === "width" || name === "height")) {
          const key = attr(node, `data-nd-${name}`);
          const proposed =
            key === undefined && [0, 0.6, 1, 5, 100].includes(Number(value))
              ? value
              : name === "height"
                ? "10"
                : "50";
          const index = bind(node, name, value, proposed);
          if (name === "height") barHeight = index;
          parts.push((values) => ` ${name}="${numberAt(values, index)}"`);
        } else if (tag === "rect" && name === "y" && numeric.test(attr(node, "height") ?? "")) {
          const baseline = Number((Number(value) + Number(attr(node, "height"))).toFixed(5));
          geometry.add(`rect · baseline ${baseline}`);
          parts.push((values) => {
            const y = barHeight === undefined ? Number(value) : baseline - numberAt(values, barHeight);
            return ` y="${Number(y.toFixed(5))}"`;
          });
        } else {
          put(name, value);
          geometry.add(`${tag} · ${name} ${value}`);
        }
      } else if (
        svg &&
        name === "transform" &&
        value.length < 160 &&
        /^(?:(?:translate|scale|rotate|matrix|skewX|skewY)\([\d., +-]+\)\s*)+$/.test(value)
      ) {
        put("transform", value);
        geometry.add(`${tag} · ${value}`);
      } else if (svg && name === "points" && (tag === "polyline" || tag === "polygon")) {
        const coords = value.trim().split(/[\s,]+/);
        if (
          coords.length >= 4 &&
          coords.length <= 256 &&
          coords.length % 2 === 0 &&
          coords.every((n) => numeric.test(n))
        ) {
          const index = collect("points", value, "0,40 25,20 50,35 75,10 100,20");
          parts.push((values) => ` points="${escapeHtml(values ? valueAt(values, index) : value)}"`);
        } else removed.attributes++;
      } else if (
        !/^data-nd-(input|reset|text|width|height|percent|axis|fields|label)$/.test(name) &&
        !(tag === "input" && /^(type|value|min|max|step)$/.test(name))
      ) {
        removed.attributes++;
        losses.add(
          [
            "href",
            "src",
            "title",
            "target",
            "alt",
            "data",
            "role",
            "onclick",
            "disabled",
            "checked",
            "min",
            "max",
            "style",
            "for",
          ].includes(name)
            ? name
            : "Unrecognized attributes",
        );
      }
    }
    if (tag === "button") parts.push(' type="button" data-nd-reset=""');
    if (tag === "input") {
      put("type", type === "number" ? "number" : type === "range" ? "range" : "checkbox");
      const index = inputs.get(node);
      if (index !== undefined) {
        const range = variables[index]?.range;
        if (range?.min !== undefined) put("min", String(range.min));
        if (range?.max !== undefined) put("max", String(range.max));
        if (range) put("step", String(range.step));
        parts.push(
          (values) =>
            ` value="${numberAt(values, index)}"` +
            (values ? ` data-nd-input="${escapeHtml(values[index]?.name ?? "")}"` : ""),
        );
      }
    }
    const literal = text(node).trim();
    const leaf = node.childNodes.every((c) => !("tagName" in c));
    const output =
      tag !== "body" &&
      leaf &&
      !(restoring && attr(node, "data-nd-label") !== undefined) &&
      (numeric.test(literal) || attr(node, "data-nd-text") !== undefined || tag === "output");
    if (output && tag !== "button") {
      const index = bind(node, "number", literal, "50");
      parts.push(">", (values) => escapeHtml(values ? valueAt(values, index) : literal));
    } else {
      if (leaf && tag !== "button" && literal && !symbolOnly(literal)) {
        const position = variables.length;
        parts.push((values) =>
          values ? ` data-nd-label="${escapeHtml(values[position]?.name ?? "")}"` : "",
        );
      }
      parts.push(">");
      if (tag === "button") parts.push("Reset");
      else for (const child of node.childNodes) renderNode(child, svg, tag);
    }
    if (!["br", "hr", "input", "col"].includes(tag)) parts.push(`</${targetTag}>`);
  }
  renderNode(body);
  if (!variables.length) throw new Error("No editable fields found. Choose the fictional rebuild.");
  if (restoring) {
    if (!stored || stored.length !== variables.length) throw new Error("Reopen a supported design package.");
    for (const [i, v] of variables.entries()) v.name = stored[i] ?? "";
  }
  function render(values: Variable[] | null, title: string) {
    const bodyText = parts.map((p) => (typeof p === "string" ? p : p(values))).join("");
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${sheet.css}</style></head>${bodyText}</html>`;
  }
  return {
    variables,
    validate: designError,
    valueAt,
    removed,
    geometry: [...geometry],
    losses: [...losses],
    original: render(null, "Source layout"),
    render: (values, title) => render(values, title),
  };
}

const withRuntime = (candidate: string) =>
  candidate.replace("</body>", () => `<script>${designRuntime}</script></body>`);

export async function packageDesign(design: Design, fields: DraftFields) {
  const error = designError(design.variables);
  if (error) throw new Error(error);
  const candidate = design.render(design.variables, fields.title);
  const html = withRuntime(candidate);
  if (new TextEncoder().encode(html).length > 512 * 1024)
    throw new Error("Simplify this design to fit the editable package limit of 512 KiB.");
  const restored = convertDesign(html, true);
  if (restored.render(restored.variables, fields.title) !== candidate)
    throw new Error(
      "This layout cannot be reopened reliably. Simplify the source or use the fictional rebuild.",
    );
  return buildTemplate(fields, { html, png: await designPng(candidate) });
}

export function reopenDesign(files: TemplateFiles) {
  const html = files["template.html"];
  if (!html.includes("<body data-nd-fields=")) return null;
  const manifest = JSON.parse(files["manifest.json"]);
  const listing = JSON.parse(files["listing.json"]);
  const fields: DraftFields = {
    ...createDesignFields(),
    title: manifest.title,
    slug: manifest.slug,
    version: manifest.version,
    creatorId: manifest.creatorId,
    displayName: listing.displayName,
    goal: manifest.goal,
    exampleBrief: manifest.exampleBrief,
    customization: manifest.customization,
  };
  const design = convertDesign(html, true);
  if (designError(design.variables) || withRuntime(design.render(design.variables, fields.title)) !== html)
    throw new Error("This package cannot be safely restored. Start a new draft from the source.");
  return { fields, design };
}

export function createDesignFields(): DraftFields {
  return {
    title: "Fictional report",
    slug: "fictional-report",
    version: "1.0.0",
    creatorId: "",
    displayName: "",
    layout: "summary",
    inputs: [],
    goal: "What changes in this scenario?",
    exampleBrief: "Use the fictional values and compare the outcomes.",
    customization:
      "Edit the named variables in the layout. Keep controls and their matching chart values in sync.",
  };
}
