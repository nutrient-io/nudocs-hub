import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { type Principal, scopeCap } from "@artifact-hub/core";
import { z } from "zod";
import { HttpError, invalid } from "./errors.js";

const id = z
  .string()
  .max(128)
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
const version = z
  .string()
  .max(64)
  .regex(/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const templateId = z
  .string()
  .max(257)
  .regex(/^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/);
const pin = z.strictObject({ template_id: templateId, version, sha256 });
const prose = z
  .string()
  .min(1)
  .max(2000)
  .regex(/^[^\p{Cc}\p{Cf}<>]+$/u);
const attribution = z.strictObject({ name: prose, license: z.enum(["Apache-2.0", "CC0-1.0"]) });
const reference = z.strictObject({ path: z.string(), sha256 });
const entry = z.strictObject({
  manifest: z.strictObject({
    schemaVersion: z.literal(1),
    templateId,
    creatorId: id,
    slug: id,
    version,
    title: prose.max(100),
    goal: prose,
    exampleBrief: prose,
    customization: prose,
    capabilities: z.tuple([]),
    supportedAgents: z.tuple([z.literal("local-cli")]),
    rights: z.strictObject({
      license: z.literal("Apache-2.0"),
      assets: z.array(attribution),
      fonts: z.array(attribution),
      derivedFrom: z.array(attribution),
    }),
    payload: reference,
    preview: reference,
  }),
  html: z.string().min(1),
  tryIt: prose,
  // Operator-reviewed lineage is separate from contributor-supplied text.
  parent: pin.optional(),
});
const catalog = z.strictObject({
  schemaVersion: z.literal(1),
  templates: z.array(entry).max(200),
  shareOrigin: z.literal("https://hub.nudocs.ai").optional(),
});
type Entry = z.infer<typeof entry>;
type Pin = z.infer<typeof pin>;
export const templateRequest = z.strictObject({
  action: z.enum(["search", "preview", "prepare"]),
  query: z.string().trim().max(160).optional(),
  template_id: templateId.optional(),
  version: version.optional(),
  sha256: sha256.optional(),
  confirmed: z.literal(true).optional(),
});
export const templateCopy = pin.extend({ as_user: z.string().min(1).max(100), confirmed: z.literal(true) });

const unavailable = () =>
  new HttpError(503, "unavailable", "The reviewed template catalog is unavailable. No cached copy was used.");
const changed = () =>
  new HttpError(409, "conflict", "The reviewed template changed. Search again and select a current version.");
const notFound = () => new HttpError(404, "not_found", "Template unavailable or withdrawn.");

// One trusted, atomically replaced local snapshot per Hub. No network fetch,
// upload, fallback to stale bytes or discovery of unreviewed submission files.
async function readCatalog(path: string | undefined) {
  if (!path) throw unavailable();
  try {
    const file = await open(path, "r");
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw unavailable();
      const bytes = await file.readFile();
      if (bytes.length !== stat.size) throw unavailable();
      const parsed = catalog.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
      if (!parsed.success) throw invalid("Expected compatible, licensed, reviewed free templates.");
      return parsed.data;
    } finally {
      await file.close();
    }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw unavailable();
  }
}

function matches(m: Entry["manifest"], p: Pin) {
  return m.templateId === p.template_id && m.version === p.version && m.payload.sha256 === p.sha256;
}
function resolveOriginal(start: Entry, entries: Map<string, Entry>) {
  const seen = new Set<string>();
  let current = start;
  while (current.parent) {
    const next = entries.get(current.parent.template_id);
    if (!next || !matches(next.manifest, current.parent) || seen.has(current.manifest.templateId))
      return null;
    seen.add(current.manifest.templateId);
    current = next;
  }
  return current.manifest;
}

export async function templates(
  path: string | undefined,
  principal: Principal,
  input: z.infer<typeof templateRequest>,
) {
  if (principal.kind === "agent" && scopeCap(principal.tokenScopes) < 1)
    throw new HttpError(403, "forbidden", "Template access requires read scope.");
  const { action, query, confirmed, ...selection } = input;
  if (
    action === "search"
      ? Object.keys(selection).length || confirmed
      : query !== undefined || (action === "prepare") !== !!confirmed
  )
    throw invalid("Search by query, preview an exact selection or confirm its preparation.");
  const selected = action === "search" ? null : pin.parse(selection);
  const snapshot = await readCatalog(path);
  const entries = new Map<string, Entry>();
  const slugs = new Set<string>();
  for (const e of snapshot.templates) {
    const m = e.manifest;
    if (
      entries.has(m.templateId) ||
      slugs.has(m.slug) ||
      m.templateId !== `${m.creatorId}/${m.slug}` ||
      m.preview.path !== `/template-previews/${m.slug}/` ||
      m.payload.path !== `/templates/${m.slug}/original.txt` ||
      m.preview.sha256 !== m.payload.sha256 ||
      Buffer.byteLength(e.html) > 2 * 1024 * 1024 ||
      Buffer.from(e.html).toString() !== e.html ||
      createHash("sha256").update(e.html).digest("hex") !== m.payload.sha256
    )
      throw changed();
    entries.set(m.templateId, e);
    slugs.add(m.slug);
  }
  const results = [];
  for (const e of entries.values()) {
    const m = e.manifest;
    if (selected && selected.template_id !== m.templateId) continue;
    if (selected && !matches(m, selected)) throw changed();
    const original = resolveOriginal(e, entries);
    if (!original) continue;
    if (query && ![m.templateId, m.title, m.goal].join(" ").toLowerCase().includes(query.toLowerCase()))
      continue;
    const template = {
      template_id: m.templateId,
      creator_id: m.creatorId,
      slug: m.slug,
      version: m.version,
      sha256: m.payload.sha256,
      title: m.title,
      goal: m.goal,
      example_brief: m.exampleBrief,
      customization: m.customization,
      license: m.rights.license,
      attribution: { assets: m.rights.assets, fonts: m.rights.fonts, derivedFrom: m.rights.derivedFrom },
      capabilities: m.capabilities,
      supported_agents: m.supportedAgents,
      preview_path: m.preview.path,
      try_it: e.tryIt,
      ...(snapshot.shareOrigin ? { preview_url: snapshot.shareOrigin + m.preview.path } : {}),
      ...(snapshot.shareOrigin || e.parent
        ? {
            original: {
              template_id: original.templateId,
              version: original.version,
              sha256: original.payload.sha256,
              title: original.title,
              ...(snapshot.shareOrigin
                ? {
                    link: [
                      snapshot.shareOrigin,
                      "templates",
                      "use",
                      original.templateId,
                      original.version,
                      original.payload.sha256,
                      "",
                    ].join("/"),
                  }
                : {}),
            },
          }
        : {}),
    };
    if (selected)
      return {
        template,
        ...(action === "prepare" ? { content_base64: Buffer.from(e.html).toString("base64") } : {}),
      };
    results.push(template);
  }
  if (selected) throw notFound();
  return { templates: results };
}
