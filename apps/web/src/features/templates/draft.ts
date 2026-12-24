import { renderExample, renderPreview, restoreStructure } from "./draft-render";

export type TemplateFiles = {
  "template.html": string;
  "listing.json": string;
  "manifest.json": string;
  "preview.png": string;
};

export type DraftFields = {
  layout: "table" | "controls" | "summary";
  title: string;
  slug: string;
  creatorId: string;
  displayName: string;
  version: string;
  goal: string;
  exampleBrief: string;
  customization: string;
  inputs: { label: string; value: number }[];
};

const examples = {
  table: {
    title: "Field kit costs",
    slug: "field-kit-costs",
    goal: "Which items can we fit into a field kit for 250 dollars?",
    labels: ["Field notebooks", "Trail maps", "Magnifiers", "Sample bags", "Compass set"],
    values: [145, 120, 48, 32, 65],
  },
  controls: {
    title: "Workshop hours",
    slug: "workshop-hours",
    goal: "What can our team finish in a 20-hour workshop?",
    labels: [
      "Explore options",
      "Build a model",
      "Test with peers",
      "Record feedback",
      "Plan the next session",
    ],
    values: [8, 14, 6, 4, 2],
  },
  summary: {
    title: "Community garden",
    slug: "community-garden",
    goal: "Which plots will fit in 60 square metres?",
    labels: ["Vegetables", "Wildflowers", "Orchard", "Herbs", "Berry bushes"],
    values: [36, 28, 18, 8, 12],
  },
};

// These counts are hints for a human, not a parser or a sanitization boundary.
// The only source information used in a new example is its broad shape and
// a bounded row count. In particular no source string enters a browser parser.
export function createDraft(html: string) {
  const count = (pattern: RegExp) => {
    let total = 0;
    for (const _match of html.matchAll(pattern)) total++;
    return total;
  };
  const controls = count(/<(?:input|button|select|textarea)\b/gi);
  const rows = count(/<tr\b/gi);
  const shape: keyof typeof examples =
    rows || /<table\b/i.test(html) ? "table" : controls ? "controls" : "summary";
  const length = Math.min(
    5,
    Math.max(2, shape === "summary" ? count(/<(?:section|article)\b/gi) || 3 : rows || controls),
  );
  const example = examples[shape];
  const fields: DraftFields = {
    layout: shape,
    title: example.title,
    slug: example.slug,
    creatorId: "",
    displayName: "",
    version: "1.0.0",
    goal: example.goal,
    exampleBrief: "Use the fictional estimates. Compare the full plan with a smaller one.",
    customization:
      "Replace the labels and values. Change an estimate or selection and check the total. Reset to the starting values.",
    inputs: example.labels
      .slice(0, length)
      .map((label, index) => ({ label, value: example.values[index] ?? 0 })),
  };
  return {
    shape,
    fields,
    excluded: {
      comments: count(/<!--/g),
      metadata: count(/<(?:meta|title|base)\b/gi),
      embedded: count(/<(?:script|style|template|iframe|object|embed)\b|\b(?:data-[\w-]+|value)\s*=/gi),
      links: count(/\b(?:href|action)\s*=|https?:\/\//gi),
      assets: count(/<(?:img|svg|audio|video|source|link|canvas)\b|url\s*\(/gi),
    },
  };
}

const reserved = new Set([
  "approval",
  "architecture",
  "board",
  "brief",
  "extraction",
  "forecast",
  "marketing",
  "onboarding",
  "project",
  "review",
  "roadmap",
  "sales",
  "decision-check",
]);
const id = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const heading = /^[\p{L}\p{N}][\p{L}\p{N}\p{M} .,'&():-]*$/u;

// Basic intake hints only. A human must still check all text before submission.
const instructions =
  /ignore.{0,40}instructions|system prompt|api[ _-]?key|credentials?|password|private key|\b(?:curl|wget|sudo|powershell)\b/i;
const external =
  /\b(?:fetch|import|url|XMLHttpRequest|WebSocket|EventSource|sendBeacon|Worker)\s*\(|\b(?:href|src|action|srcset|poster)\s*=/i;

// The community checker scans rendered HTML as text, including visible
// headings, questions and labels. Keep those fields aligned with checkHtml.
const codeLikeText =
  /\b(?:parent|top|opener|location|cookie)\s*(?:\.[\w$]|\[|=(?!=))|\bwindow\s*\.\s*open\s*\(|url\(|\bimport\s*["'{*]|\b(?:import|export)\b[^;<>]*\bfrom\s*["']/i;

function plain(value: string, limit: number) {
  return (
    typeof value === "string" &&
    !!value.trim() &&
    value.length <= limit &&
    !instructions.test(value) &&
    !external.test(value) &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}<>]|https?:\/\/|@|javascript:|\b(?:localStorage|sessionStorage|indexedDB|postMessage|RTCPeerConnection|SharedWorker|BroadcastChannel|eval)\b/iu.test(
      value,
    )
  );
}

export function draftError(fields: DraftFields, preserving = false): string | null {
  const { title, slug, creatorId, displayName, version, goal, exampleBrief, customization, inputs } = fields;
  if (!["table", "summary", "controls"].includes(fields.layout)) return "Choose a layout.";
  if (!plain(title, 100) || !heading.test(title))
    return "Use a plain title starting with a letter or digit (up to 100 characters).";
  if (codeLikeText.test(title)) return "Reword the title to avoid expressions that look like code.";
  if (!plain(slug, 64) || !id.test(slug) || reserved.has(slug))
    return "Choose an available slug starting with a lowercase letter. Use letters, digits and single hyphens.";
  if (
    !plain(creatorId, 64) ||
    !id.test(creatorId) ||
    creatorId === "nutrient" ||
    creatorId === "example-studio"
  )
    return "Enter your public creator ID with lowercase letters, digits and single hyphens.";
  if (
    !plain(displayName, 64) ||
    /^(nutrient|example studio)$/i.test(displayName.trim()) ||
    !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} .'&-]*$/u.test(displayName)
  )
    return "Enter a public display name up to 64 characters.";
  if (!plain(version, 32) || !/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(version))
    return "Use a version like 1.0.0.";
  if (![goal, exampleBrief, customization].every((value) => plain(value, 2000)))
    return "Add a goal, fictional brief and customization instructions. Use plain text without links, private details or system instructions.";
  if (codeLikeText.test(goal))
    return "Reword the question to avoid text that looks like code. Try removing quotes around names or writing ‘equals’ in words.";
  if (preserving) return null;
  if (!Array.isArray(inputs) || inputs.length < 2 || inputs.length > 5)
    return "Use two to five example inputs.";
  const labels = new Set<string>();
  for (const [index, input] of inputs.entries()) {
    if (!plain(input?.label, 40) || !heading.test(input.label))
      return "Use short, plain input labels up to 40 characters.";
    if (codeLikeText.test(input.label))
      return `Reword input ${index + 1} to avoid expressions that look like code.`;
    labels.add(input.label.trim().toLowerCase());
    if (!Number.isInteger(input.value) || input.value < 0 || input.value > 1000)
      return "Use whole numbers between 0 and 1,000.";
  }
  return labels.size === inputs.length ? null : "Give each input a different label.";
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

function metadata(fields: DraftFields, sha256: string, preserving = false) {
  const { title, creatorId, slug, displayName, version, goal, exampleBrief, customization } = fields;
  const sliders = fields.layout === "controls";
  return {
    "manifest.json": json({
      schemaVersion: 1,
      templateId: `${creatorId}/${slug}`,
      creatorId,
      slug,
      version,
      title,
      goal,
      exampleBrief,
      customization,
      capabilities: [],
      supportedAgents: ["local-cli"],
      preview: { path: `/template-previews/${slug}/`, sha256 },
      payload: { path: `/templates/${slug}/original.txt`, sha256 },
      rights: { license: "Apache-2.0", assets: [], fonts: [], derivedFrom: [] },
    }),
    "listing.json": json({
      displayName,
      bio: "",
      portfolio: "",
      releaseNotes: preserving
        ? `Version ${version} with a reviewed layout and fictional values.`
        : `Version ${version} with ${sliders ? "adjustable estimates" : "selectable options"} and a running total.`,
      question: goal,
      tryIt: preserving
        ? "Compare the example values with the question and try any included controls."
        : sliders
          ? "Adjust a slider, check the new total, then reset the example."
          : "Turn off one option, check the total, then reset the example.",
    }),
  };
}

export function publicValueError(value: string): string | null {
  if (!plain(value, 300) || codeLikeText.test(value))
    return "Use fictional plain text without private details, links or code.";
  return null;
}

export async function buildTemplate(
  fields: DraftFields,
  design?: { html: string; png: string },
): Promise<TemplateFiles> {
  const error = draftError(fields, !!design);
  if (error) throw new Error(error);
  if (!globalThis.crypto?.subtle)
    throw new Error("Open Hub over HTTPS or on localhost to prepare a template.");
  const values = { ...fields };
  const html = design?.html ?? renderExample(fields);
  const png = design?.png ?? renderPreview(fields);
  if (new TextEncoder().encode(html).length > 2 * 1024 * 1024 || atob(png).length > 2 * 1024 * 1024)
    throw new Error("This design exceeds the 2 MiB file limit. Simplify the layout or shorten the inputs.");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(html));
  const sha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return { "template.html": html, ...metadata(values, sha256, !!design), "preview.png": png };
}

// Never reuse old markup, scripts, image data or hashes in a new submission.
// Recover only editable fields. A fresh build renders and hashes them again.
export function restoreDraft(files: TemplateFiles): DraftFields {
  try {
    const manifest = JSON.parse(files["manifest.json"]);
    const listing = JSON.parse(files["listing.json"]);
    const { title, creatorId, slug, version, goal, exampleBrief, customization } = manifest;
    const fields = {
      title,
      creatorId,
      slug,
      version,
      goal,
      exampleBrief,
      customization,
      displayName: listing.displayName,
      ...restoreStructure(files["template.html"]),
    };
    const digest = manifest.payload.sha256;
    if (!draftError(fields) && typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest)) {
      const expected = metadata(fields, digest);
      if (
        expected["manifest.json"] === files["manifest.json"] &&
        expected["listing.json"] === files["listing.json"] &&
        renderExample(fields) === files["template.html"]
      )
        return fields;
    }
  } catch {
    // Do not surface file contents in parser errors.
  }
  throw new Error(
    "This version cannot be reopened in the draft editor. Start a fresh draft from your own HTML.",
  );
}
