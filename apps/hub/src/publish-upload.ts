import {
  type AgentPrincipal,
  DataClassNotEnabledError,
  ensureOrg,
  InvalidPublishUploadToken,
  isUpdateUploadToken,
  normalizeCapabilities,
  type PublishUploadPolicy,
  preparePublishUpload,
  prepareUpdateUpload,
  readPublishUpload,
  readUpdateUpload,
} from "@artifact-hub/core";
import { z } from "zod";
import { emailDomainAllowed } from "./auth.js";
import { mediaTypeOf, readMultipart } from "./body.js";
import { HttpError, invalid, tooLarge, unauthenticated } from "./errors.js";
import { activeOidcIssuer } from "./oidc.js";
import * as ops from "./ops.js";
import { normalizeTitle } from "./validate.js";

export const PUBLISH_UPLOAD_PATH = "/api/public/upload";
const MULTIPART_OVERHEAD_BYTES = 8 * 1024;

export const preparePublishInput = z
  .object({
    kind: ops.kindSchema,
    title: z.string(),
    message: ops.messageSchema.optional(),
    data_class: ops.dataClassSchema.optional(),
    capabilities: z.array(z.string()).optional().describe("HTML only. The owner approves these in the Hub."),
    size: z.number().int().positive().describe("The exact size of the file in bytes."),
    sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/i)
      .describe("The file's SHA-256 in hexadecimal."),
  })
  .strict();

export const prepareUpdateInput = z
  .object({
    item_id: ops.entityIdSchema.describe("The item ULID to add a version to."),
    message: ops.messageSchema.optional().describe("What changed in this version."),
    base_version: ops.entityIdSchema
      .optional()
      .describe(
        "Optional precondition: the version ULID you read and based this update on. " +
          "Pass `base_version` when updating DOCX items so you do not overwrite a newer version " +
          "(returns stale_base if the item moved).",
      ),
    capabilities: z
      .array(z.string())
      .optional()
      .describe("HTML only. Omit to keep the current version's capabilities; pass [] to clear."),
    size: z.number().int().positive().describe("The exact size of the file in bytes."),
    sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/i)
      .describe("The file's SHA-256 in hexadecimal."),
  })
  .strict();

export async function preparePublish(
  ctx: ops.OpsContext,
  principal: AgentPrincipal,
  args: z.infer<typeof preparePublishInput>,
) {
  const { config } = ctx;
  if (args.size > config.maxUploadBytes) throw tooLarge();
  if (args.kind === "html" && args.size > config.maxHtmlBytes) throw tooLarge("html");
  if (args.data_class === "customer" && !ctx.deps.allowCustomerDataClass) {
    throw new DataClassNotEnabledError("customer");
  }
  const capabilities = normalizeCapabilities(args.capabilities ?? []);
  if (capabilities.length && args.kind !== "html") throw invalid("only html declares capabilities");
  if (capabilities.length && args.data_class === "customer") {
    throw invalid("customer items are static-only and cannot declare bridge capabilities");
  }
  const { token, expiresAt } = await preparePublishUpload(ctx.deps.db, principal, {
    kind: args.kind,
    title: normalizeTitle(args.title),
    fileSize: args.size,
    fileSha256: args.sha256.toLowerCase(),
    issuedAuthMode: config.authMode,
    ...(args.message !== undefined ? { message: args.message } : {}),
    ...(args.data_class !== undefined ? { dataClass: args.data_class } : {}),
    capabilities,
  });
  return {
    upload_url: new URL(PUBLISH_UPLOAD_PATH, config.appOrigin).href,
    upload_token: token,
    expires_at: expiresAt.toISOString(),
  };
}

export async function prepareUpdate(
  ctx: ops.OpsContext,
  principal: AgentPrincipal,
  args: z.infer<typeof prepareUpdateInput>,
) {
  const { config } = ctx;
  if (args.size > config.maxUploadBytes) throw tooLarge();
  const capabilities = args.capabilities !== undefined ? normalizeCapabilities(args.capabilities) : undefined;
  const { token, expiresAt } = await prepareUpdateUpload(ctx.deps.db, principal, args.item_id, {
    fileSize: args.size,
    fileSha256: args.sha256.toLowerCase(),
    maxHtmlBytes: config.maxHtmlBytes,
    issuedAuthMode: config.authMode,
    ...(args.message !== undefined ? { message: args.message } : {}),
    ...(args.base_version !== undefined ? { baseVersionId: args.base_version } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
  });
  return {
    upload_url: new URL(PUBLISH_UPLOAD_PATH, config.appOrigin).href,
    upload_token: token,
    expires_at: expiresAt.toISOString(),
  };
}

async function readSingleUploadFile(
  req: Request,
  maxUploadBytes: number,
  expectedSize: number,
  recheckTicket?: () => Promise<unknown>,
) {
  if (expectedSize > maxUploadBytes) throw tooLarge();
  if (mediaTypeOf(req) !== "multipart/form-data") {
    throw new HttpError(415, "unsupported_media_type", "expected multipart/form-data");
  }
  let form: FormData;
  try {
    form = await readMultipart(req, Math.min(maxUploadBytes, expectedSize) + MULTIPART_OVERHEAD_BYTES);
  } catch (err) {
    if (recheckTicket) await recheckTicket();
    throw err;
  }
  // Recheck ticket and source-token expiry after the bounded multipart read and BEFORE reporting
  // part-count or file-size mismatches so an expired ticket always answers 401.
  if (recheckTicket) await recheckTicket();
  const file = form.get("file");
  if (file === null || typeof file === "string" || [...form.keys()].length !== 1) {
    throw invalid("exactly one file part named 'file' is required");
  }
  if (file.size !== expectedSize) {
    throw invalid("uploaded file does not match the authorized size and SHA-256");
  }
  return new Uint8Array(await file.arrayBuffer());
}

export async function publishUpload(ctx: ops.OpsContext, req: Request) {
  try {
    const token = /^Bearer +(\S+) *$/i.exec(req.headers.get("authorization") ?? "")?.[1];
    if (!token) throw new InvalidPublishUploadToken();
    const org = await ensureOrg(ctx.deps.db, { name: ctx.config.orgName });
    const uploadPolicy: PublishUploadPolicy = {
      expectedOrgId: org.id,
      expectedAuthMode: ctx.config.authMode,
      expectedOidcIssuer: activeOidcIssuer(ctx.config),
      allowSourceToken: ctx.config.authMode !== "cloudflare-access",
      ...(ctx.config.authMode !== "cloudflare-access"
        ? { requireAgentTokensEnabled: { defaults: ctx.config.features } }
        : {}),
      isEmailAllowed: (e) => emailDomainAllowed(e, ctx.config.allowedEmailDomains),
    };
    if (isUpdateUploadToken(token)) {
      const ticket = await readUpdateUpload(ctx.deps.db, token, uploadPolicy);
      const bytes = await readSingleUploadFile(req, ctx.config.maxUploadBytes, ticket.fileSize, () =>
        readUpdateUpload(ctx.deps.db, token, uploadPolicy),
      );
      const principal: AgentPrincipal = {
        kind: "agent",
        agentId: ticket.agentId,
        onBehalfOfUserId: ticket.userId,
        tokenScopes: ["publish"],
        ...(ticket.sourceTokenId ? { tokenId: ticket.sourceTokenId } : {}),
      };
      return await ops.update(
        ctx,
        principal,
        ticket.itemId,
        {
          kind: ticket.kind,
          message: ticket.message ?? undefined,
          ...(ticket.baseVersionId ? { baseVersion: ticket.baseVersionId } : {}),
          ...(ticket.capabilities !== null ? { capabilities: ticket.capabilities } : {}),
          bytes,
        },
        { uploadTokenHash: ticket.tokenHash, uploadPolicy },
      );
    }
    const ticket = await readPublishUpload(ctx.deps.db, token, uploadPolicy);
    const bytes = await readSingleUploadFile(req, ctx.config.maxUploadBytes, ticket.fileSize, () =>
      readPublishUpload(ctx.deps.db, token, uploadPolicy),
    );
    const principal: AgentPrincipal = {
      kind: "agent",
      agentId: ticket.agentId,
      onBehalfOfUserId: ticket.userId,
      tokenScopes: ["publish"],
      ...(ticket.sourceTokenId ? { tokenId: ticket.sourceTokenId } : {}),
    };
    return await ops.publish(
      ctx,
      principal,
      {
        kind: ticket.kind,
        title: ticket.title,
        message: ticket.message ?? undefined,
        dataClass: ticket.dataClass,
        ...(ticket.capabilities ? { capabilities: ticket.capabilities } : {}),
        bytes,
      },
      ticket.tokenHash,
      uploadPolicy,
    );
  } catch (err) {
    if (!(err instanceof InvalidPublishUploadToken)) throw err;
    throw unauthenticated();
  }
}
