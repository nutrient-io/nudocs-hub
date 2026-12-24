import { createHash } from "node:crypto";
import {
  type AdminActorVerification,
  decideTemplate,
  getTemplateSubmission,
  listTemplateSubmissions,
  NotFoundError,
  normalizeId,
  readVersionPrepared,
  submitTemplate,
} from "@artifact-hub/core";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { type AuthContext, type AuthEnv, emailDomainAllowed } from "./auth.js";
import { readJson } from "./body.js";
import type { Config } from "./config.js";
import { HttpError, invalid, tooLarge } from "./errors.js";
import { canonicalId, entityIdSchema, type OpsContext } from "./ops.js";

// A development wildcard must never give every local account access to drafts.
export function templateReviewAccess(config: Config, email: string) {
  const reviewers = config.adminEmails.filter(
    (entry) => entry !== "*" && emailDomainAllowed(entry, config.allowedEmailDomains),
  );
  return {
    can_review_templates: reviewers.includes(email),
    template_review_enabled: reviewers.some((entry) => entry !== email),
  };
}

const maxFile = 2 * 1024 * 1024;
const maxMetadata = 64 * 1024;
const textFile = (max: number) =>
  z
    .string()
    .min(1)
    .refine(
      (s) =>
        !s.includes("\x00") &&
        !s.includes("\r") &&
        Buffer.byteLength(s) <= max &&
        Buffer.from(s).toString() === s,
      "Expected size-limited UTF-8 text with LF line endings",
    );
const id = z.string().transform((raw) => {
  const result = normalizeId(raw);
  if (!result) throw new NotFoundError();
  return result;
});
const submission = z.strictObject({
  files: z.strictObject({
    "listing.json": textFile(maxMetadata),
    "manifest.json": textFile(maxMetadata),
    "preview.png": z
      .string()
      .min(1)
      .max(Math.ceil(maxFile / 3) * 4),
    "template.html": textFile(maxFile),
  }),
  source: z.strictObject({ item_id: id, version_id: id }).optional(),
  previous_id: id.optional(),
  as_user: entityIdSchema.max(100),
  reviewed: z.literal(true),
  rights: z.literal(true),
});

const slug = z
  .string()
  .max(128)
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
const version = z
  .string()
  .max(64)
  .regex(/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/);
const decision = z.strictObject({
  as_user: entityIdSchema.max(100),
  slug,
  version,
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  reviewer: slug,
  reason: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .regex(/^[^<>\p{Cc}\p{Cf}]+$/u),
  status: z.enum(["approved", "changes-requested", "rejected", "published"]),
  checks: z
    .array(z.enum(["identity", "rights", "source", "instructions", "accessibility", "isolated-preview"]))
    .max(6)
    .optional(),
});

const prose = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .regex(/^[^<>\p{Cc}\p{Cf}]+$/u);
const fileRef = z.strictObject({ path: z.string(), sha256: z.string() });
const manifest = z.strictObject({
  schemaVersion: z.literal(1),
  slug,
  version,
  creatorId: slug,
  templateId: z.string(),
  title: prose,
  goal: prose,
  exampleBrief: prose,
  customization: prose,
  preview: fileRef,
  payload: fileRef,
  capabilities: z.tuple([]),
  supportedAgents: z.tuple([z.literal("local-cli")]),
  rights: z.strictObject({
    license: z.literal("Apache-2.0"),
    assets: z.tuple([]),
    fonts: z.tuple([]),
    derivedFrom: z.tuple([]),
  }),
});
const listing = z.strictObject({
  displayName: prose,
  bio: z.union([z.literal(""), prose]),
  portfolio: z.union([z.literal(""), z.url({ protocol: /^https$/ })]),
  question: prose,
  tryIt: prose,
  releaseNotes: prose,
});

// Check the PNG envelope without decoding or inflating untrusted pixels.
function inspectPng(encoded: string) {
  const png = Buffer.from(encoded, "base64");
  if (
    png.length < 57 ||
    png.length > maxFile ||
    png.toString("base64") !== encoded ||
    png.subarray(0, 16).toString("hex") !== "89504e470d0a1a0a0000000d49484452" ||
    ![16, 20].every((offset) => png.readUInt32BE(offset) > 0 && png.readUInt32BE(offset) <= 4096) ||
    png.subarray(-12).toString("hex") !== "0000000049454e44ae426082"
  ) {
    throw invalid("Use a PNG preview up to 2 MiB and 4096 pixels per side");
  }
  let imageData = false;
  for (let offset = 8; offset < png.length; ) {
    if (offset + 12 > png.length) throw invalid("Truncated preview.png");
    const size = png.readUInt32BE(offset);
    const type = png.toString("latin1", offset + 4, offset + 8);
    if (["eXIf", "tEXt", "zTXt", "iTXt"].includes(type)) throw invalid("Remove metadata from preview.png");
    if (type === "IDAT" && size > 0) imageData = true;
    offset += size + 12;
    if (offset > png.length || (offset === png.length) !== (type === "IEND")) {
      throw invalid("Invalid preview.png chunk");
    }
  }
  if (!imageData) throw invalid("Missing preview.png image data");
}

// Only check the file envelope and candidate identity here. Nothing in this
// package is trusted, interpreted as instructions or run inside Hub.
function inspectFiles(files: z.infer<typeof submission>["files"]) {
  inspectPng(files["preview.png"]);
  let metadata: z.infer<typeof manifest>;
  try {
    metadata = manifest.parse(JSON.parse(files["manifest.json"]));
    listing.parse(JSON.parse(files["listing.json"]));
  } catch {
    throw invalid("Check the template manifest, listing and redistribution terms");
  }
  const sha = createHash("sha256").update(files["template.html"]).digest("hex");
  if (
    metadata.templateId !== `${metadata.creatorId}/${metadata.slug}` ||
    metadata.preview.path !== `/template-previews/${metadata.slug}/` ||
    metadata.payload.path !== `/templates/${metadata.slug}/original.txt` ||
    metadata.preview.sha256 !== sha ||
    metadata.payload.sha256 !== sha
  ) {
    throw invalid("Template identity or HTML digest differs from the manifest");
  }
  return { slug: metadata.slug, version: metadata.version };
}

export function registerTemplateRoutes(
  app: Hono<AuthEnv>,
  { deps, config }: OpsContext,
  requireSameUser: (c: Context<AuthEnv>, user: string | undefined) => void,
  verify: (auth: AuthContext) => AdminActorVerification,
) {
  const who = (c: Context<AuthEnv>, reviewer = false, submitting = false) => {
    const auth = c.get("auth");
    if (auth.via === "agent")
      throw new HttpError(403, "forbidden", "Templates require a personal browser session");
    const verification = verify(auth);
    const allowed = (email: string) => {
      const permissions = templateReviewAccess(config, email);
      return (
        verification.isActorAllowed(email) &&
        (!reviewer || permissions.can_review_templates) &&
        (!submitting || permissions.template_review_enabled)
      );
    };
    if (!allowed(auth.user.email))
      throw new HttpError(403, "forbidden", "A separate named organization reviewer is required");
    requireSameUser(c, canonicalId(c.req.query("as_user")));
    return {
      principal: auth.principal,
      reviewer,
      verification: { ...verification, isActorAllowed: allowed },
    };
  };

  app.get("/api/items/:id/versions/:versionId/template-source", async (c) => {
    const user = who(c);
    const read = await readVersionPrepared(
      deps,
      user.principal,
      id.parse(c.req.param("id")),
      id.parse(c.req.param("versionId")),
      {
        purpose: "download",
        ownerOnly: true,
        actorVerification: user.verification,
        accept(item) {
          if (item.kind !== "html") throw invalid("Only HTML items can be used as template sources");
        },
        async reserveInput(size) {
          if (size > config.maxHtmlBytes) throw tooLarge("HTML source");
          return () => {};
        },
        prepare: (bytes) => new TextDecoder().decode(bytes),
      },
    );
    return c.json({ html: read.result }, 200, { "Cache-Control": "no-store" });
  });

  const mine = "/api/template-submissions";
  const inbox = "/api/org/template-submissions";
  for (const path of [mine, inbox]) {
    app.get(path, async (c) => {
      const submissions = await listTemplateSubmissions(deps.db, who(c, path === inbox));
      return c.json({ submissions }, 200, { "Cache-Control": "no-store" });
    });
    app.get(`${path}/:id`, async (c) => {
      const result = await getTemplateSubmission(
        deps.db,
        who(c, path === inbox),
        id.parse(c.req.param("id")),
      );
      return c.json(result, 200, { "Cache-Control": "no-store" });
    });
  }
  app.post(mine, async (c) => {
    const user = who(c, false, true);
    const parsed = submission.safeParse(await readJson(c.req.raw, 8 * 1024 * 1024));
    if (!parsed.success) throw invalid("Review all four files and confirm redistribution rights");
    const body = parsed.data;
    requireSameUser(c, body.as_user);
    const row = await submitTemplate(deps.db, user, { ...body, ...inspectFiles(body.files) });
    return c.json({ submission: row }, 201, { "Cache-Control": "no-store" });
  });
  app.post(`${inbox}/:id/decision`, async (c) => {
    const user = who(c, true);
    const parsed = decision.safeParse(await readJson(c.req.raw, maxMetadata));
    if (!parsed.success) throw invalid("Check the review decision fields and reason");
    const body = parsed.data;
    requireSameUser(c, body.as_user);
    const row = await decideTemplate(deps.db, user, id.parse(c.req.param("id")), body);
    return c.json({ submission: row }, 200, { "Cache-Control": "no-store" });
  });
}
