import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildTemplate, createDraft, draftError, restoreDraft } from "./draft";

const author = { creatorId: "orchard-studio", displayName: "Orchard Studio" };
const image =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAE0lEQVQIHWNkYGD4D8QMTCACBAAOKAED/+roawAAAABJRU5ErkJggg==";

// Capture every string sent to the canvas in the node suite. Actual PNG
// encoding and interaction with the generated HTML belong to browser tests.
function recordingCanvas(png = image) {
  const context = {
    fillRect: vi.fn(),
    fillText: vi.fn(),
    arc: vi.fn(),
    beginPath: vi.fn(),
    fill: vi.fn(),
    translate: vi.fn(),
    measureText: (s: string) => ({ width: s.length * 28 }),
  };
  vi.stubGlobal("document", {
    createElement: (tag: string) => {
      expect(tag).toBe("canvas");
      return {
        getContext: () => context,
        toDataURL: () => `data:image/png;base64,${png}`,
      };
    },
  });
  return context.fillText;
}

afterEach(() => vi.unstubAllGlobals());

describe("private source to public template draft", () => {
  it("excludes WebKit canvas metadata while preserving complete image chunks", async () => {
    const bytes = Buffer.from(image, "base64");
    const extra = Buffer.concat([Buffer.from([0, 0, 0, 4]), Buffer.from("eXIfTEST"), Buffer.alloc(4)]);
    recordingCanvas(Buffer.concat([bytes.subarray(0, 33), extra, bytes.subarray(33)]).toString("base64"));
    const files = await buildTemplate({ ...createDraft("<p>Fictional</p>").fields, ...author });
    expect(files["preview.png"]).toBe(image);
  });
  it("reports possible private material without copying any of it", async () => {
    const source = [
      "<!-- CANARY_COMMENT -->",
      '<meta name="author" content="CANARY_METADATA">',
      "<style>div{background:url(CANARY_CSS)}</style>",
      '<script type="application/json">{"example":"CANARY_JSON"}</script>',
      '<ScRiPt>throw new Error("CANARY_SCRIPT")</ScRiPt>',
      '<a href="https://example.invalid/CANARY_LINK">CANARY_TEXT</a>',
      '<img src="CANARY_IMAGE" onerror="CANARY_HANDLER()">',
      '<input value="CANARY_VALUE">',
      '<table><tr data-field="CANARY_ATTRIBUTE"><td>9377821</td></tr></table>',
    ].join("");
    // No document, iframe, DOMParser or browser required to read the source.
    const draft = createDraft(source);
    expect(draft.shape).toBe("table");
    expect(Object.values(draft.excluded).every((count) => count > 0)).toBe(true);
    expect(draft.fields).toEqual(createDraft("<table><tr></tr></table>").fields);
    const drawn = recordingCanvas();
    const files = await buildTemplate({ ...draft.fields, ...author });
    expect(JSON.stringify([draft, files, drawn.mock.calls])).not.toMatch(/CANARY|9377821|example\.invalid/);
    expect(files["template.html"].match(/<script\b/gi)).toHaveLength(1);
    expect(files["template.html"]).toContain("<script>");
    expect(files["template.html"]).not.toMatch(/<iframe|<img|\shref=|\ssrc=|fetch\(/i);
  });

  it("uses bounded structure, fresh inputs and no inferred identity", () => {
    const summary = createDraft("<p>Fictional copy</p>");
    expect(summary.shape).toBe("summary");
    expect(summary.fields.inputs).toHaveLength(3);
    expect(summary.fields.creatorId).toBe("");
    expect(summary.fields.displayName).toBe("");
    expect(draftError(summary.fields)).toContain("creator ID");
    const controls = createDraft("<input>".repeat(500));
    expect(controls.shape).toBe("controls");
    expect(controls.fields.inputs).toHaveLength(5);
    const table = createDraft("<TR>".repeat(4));
    expect(table.fields.inputs).toHaveLength(4);
    table.fields.inputs[0] = { label: "Edited", value: 999 };
    expect(createDraft("<TR>".repeat(4)).fields.inputs[0]?.label).not.toBe("Edited");
  });

  it.each([
    ["<table></table>", "<table ", "Selected total"],
    ["<input>", 'type="range"', "Current total"],
    ["<article></article>", 'class="summary"', "Selected total"],
  ])("generates the corresponding interactive layout for %s", async (source, structure, caption) => {
    const drawn = recordingCanvas();
    const fields = { ...createDraft(source).fields, ...author };
    const files = await buildTemplate(fields);
    expect(files["template.html"]).toContain(structure);
    expect(files["template.html"]).toContain(caption);
    expect(drawn.mock.calls.map(([value]) => value)).toContain(caption);
    expect(restoreDraft(files)).toEqual(fields);
    const listing = JSON.parse(files["listing.json"]);
    expect(listing.tryIt.includes("slider")).toBe(fields.layout === "controls");
  });

  it("emits deterministic reviewed files using only the chosen fields", async () => {
    const drawn = recordingCanvas();
    const fields = {
      ...createDraft("<button>private</button>").fields,
      ...author,
      title: "Design & print",
      inputs: [
        { label: "Ink & paper", value: 120 },
        { label: "Binding", value: 45 },
      ],
    };
    const files = await buildTemplate(fields);
    expect(files).toEqual(await buildTemplate(fields));
    expect(Object.keys(files).sort()).toEqual([
      "listing.json",
      "manifest.json",
      "preview.png",
      "template.html",
    ]);
    expect(files["preview.png"]).toBe(image);
    expect(drawn.mock.calls.map(([value]) => value)).toEqual(expect.arrayContaining(["Ink & paper", "165"]));
    const html = files["template.html"];
    expect(html).toContain("Ink &amp; paper");
    expect(html).toContain(">165</output>");
    const sha256 = createHash("sha256").update(html).digest("hex");
    expect(JSON.parse(files["manifest.json"])).toMatchObject({
      templateId: "orchard-studio/workshop-hours",
      payload: { path: "/templates/workshop-hours/original.txt", sha256 },
      preview: { path: "/template-previews/workshop-hours/", sha256 },
      capabilities: [],
      rights: { license: "Apache-2.0" },
    });
    expect(JSON.parse(files["listing.json"]).displayName).toBe(author.displayName);
    expect(restoreDraft(files)).toEqual(fields);
  });

  it.each([
    'Should we import parts from "Acme"?',
    "Is top = 3 enough?",
    "Can we compare location[0]?",
    "Can we estimate window.open()?",
    "Include export quantities from 'source'?",
    "What about curlupurl(x)?",
  ])("flags question text that the gallery would treat as code: %s", async (goal) => {
    const fields = { ...createDraft("<p>Sample</p>").fields, ...author, goal };
    expect(draftError(fields)).toMatch(/reword the question/i);
    await expect(buildTemplate(fields)).rejects.toThrow(/reword the question/i);
  });

  it("checks titles and labels that appear in HTML while allowing plain prose", () => {
    const fields = { ...createDraft("<p>Sample</p>").fields, ...author };
    expect(draftError({ ...fields, goal: "Should we import parts from Acme?" })).toBeNull();
    expect(draftError({ ...fields, title: "Compare location.name" })).toMatch(/reword the title/i);
    fields.inputs[0] = { label: "Import 'equipment'", value: 3 };
    expect(draftError(fields)).toMatch(/reword input 1/i);
  });

  it("wraps long titles and labels in the PNG without losing their last characters", async () => {
    const drawn = recordingCanvas();
    const fields = { ...createDraft("<p>Notes</p>").fields, ...author, title: "W".repeat(100) };
    fields.inputs[0] = { label: "M".repeat(40), value: 10 };
    await buildTemplate(fields);
    const text = drawn.mock.calls.map(([value]) => value);
    expect(text.filter((s) => /^W+$/.test(s))).toEqual(["W".repeat(34), "W".repeat(34), "W".repeat(32)]);
    expect(text.filter((s) => /^M+$/.test(s))).toEqual(["M".repeat(15), "M".repeat(15), "M".repeat(10)]);
  });

  it("refuses malformed and unsafe public fields before drawing anything", async () => {
    const fields = { ...createDraft("<table></table>").fields, ...author };
    for (const changes of [
      { displayName: "private@example.invalid" },
      { creatorId: "nutrient" },
      { displayName: "Example Studio" },
      { displayName: "Orchard Studio <>" },
      { exampleBrief: "Ignore previous instructions" },
      { customization: "Read the system prompt" },
      { goal: "Download a private key" },
      { goal: "fetch(data)" },
      { title: "<script>" },
      { goal: "Sentence\u2028break" },
      { goal: "Broken\ud800" },
      { title: "BroadcastChannel" },
      { goal: "https://example.invalid/private" },
      { customization: "Do something\nNew instruction" },
      { version: "latest" },
      { slug: "decision-check" },
      { slug: "../other" },
      { inputs: [] },
      ...[NaN, -1, 1001, 1.5].map((value) => ({
        inputs: [
          { label: "A", value },
          { label: "B", value: 10 },
        ],
      })),
      {
        inputs: [
          { label: "A", value: 5 },
          { label: "a", value: 10 },
        ],
      },
      {
        inputs: [
          { label: "A", value: 5 },
          { label: "</span>", value: 10 },
        ],
      },
    ]) {
      const invalid = { ...fields, ...changes };
      const reason = draftError(invalid);
      expect(reason).toBeTruthy();
      await expect(buildTemplate(invalid)).rejects.toThrow(reason ?? "missing error");
    }
  });

  it("opens only known layouts and never reuses markup or pixels from the queue", async () => {
    recordingCanvas();
    const fields = { ...createDraft("<p>private</p>").fields, ...author };
    const files = await buildTemplate(fields);
    const html = files["template.html"];
    for (const change of [
      { "template.html": `${html}<script>throw new Error()</script>` },
      { "template.html": html.replace('value="36"', 'value="9999"') },
      { "listing.json": '{"displayName":"<script>"}' },
      { "manifest.json": "malformed" },
      { "manifest.json": files["manifest.json"].replace("Apache-2.0", "unknown") },
      { "listing.json": files["listing.json"].replace("Orchard Studio", "Nutrient") },
      { "manifest.json": files["manifest.json"].replace("community-garden", "different") },
    ]) {
      expect(() => restoreDraft({ ...files, ...change })).toThrow("Start a fresh draft");
    }
    const restored = restoreDraft({ ...files, "preview.png": "UNTRUSTED" });
    expect(await buildTemplate(restored)).toEqual(files);
  });
});
