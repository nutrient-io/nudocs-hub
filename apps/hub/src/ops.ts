// The operations behind both agent surfaces. HTTP routes (app.ts) and MCP tools (mcp.ts)
// parse their own transport format, then call these functions with the authenticated
// principal. Validation (kind and bytes, titles, sizes, capabilities, sharing input and the
// email-domain rule), the core access checks and the audit rows are therefore the same on
// both surfaces by construction. Each function returns the JSON-ready result.

import {
  type Actor,
  AiGatewayError,
  type AiGatewayProvider,
  APPROVAL_DECISIONS,
  type ApprovalView,
  type ArtifactFileBytes,
  type ArtifactFileGateFacts,
  type ArtifactFileView,
  type AuditEventView,
  addArtifactFile,
  addVersion,
  assertCurrentAccess,
  BridgeAccessDenied,
  BridgeDeadlineError,
  BridgeError,
  COLLECTION_DESCRIPTION_MAX,
  COLLECTION_NAME_MAX,
  type CollectionView,
  type CommentActivity,
  type CommentAnchor,
  type CommentView,
  ConnectorError,
  type ConnectorRegistry,
  type CoreDeps,
  CoreError,
  cancelApproval,
  checkAddArtifactFileAdmission,
  commentActivity,
  createCollection,
  DATA_CLASSES,
  type DataClass,
  decideApproval,
  declaredCapabilities,
  deleteArtifactFile,
  deleteArtifactState,
  deleteCollection,
  deleteComment,
  deleteThread,
  editComment,
  GRANTABLE_ROLES,
  type GrantableRole,
  type GuestItemAccess,
  getArtifactFile,
  getArtifactState,
  getDashboardSummary,
  getItem,
  getOrBuildGuestRendition,
  getOrBuildRendition,
  getOrgFeatureOverrides,
  ITEM_SCOPES,
  ITEM_SORT_KEYS,
  type ItemKind,
  type ItemScope,
  type ItemSortKey,
  type ItemView,
  isExternalBridgeMethod,
  listApprovals,
  listArtifactFiles,
  listArtifactState,
  listCapabilityApprovals,
  listCollections,
  listCommentAnchors,
  listGrants,
  listItemCollections,
  listItemsPage,
  listThreads,
  listVersions,
  MAX_APPROVAL_NOTE_CHARS,
  MAX_COLLECTIONS_PER_ITEM,
  MAX_SHARE_PEOPLE,
  NotFoundError,
  normalizeCapabilities,
  normalizeId,
  type Principal,
  type PublishUploadPolicy,
  parseCommentAnchor,
  pickRenditionRoute,
  publishItem,
  type ReadPurpose,
  type RenditionResult,
  type RenditionRoute,
  readBridgeRender,
  readCachedRendition,
  readVersionBytes,
  readVersionPrepared,
  recordGuestRenditionRead,
  recordItemGet,
  recordRenditionRead,
  renameItem,
  replyToThread,
  requestApproval,
  resolveActor,
  resolveFeatureFlags,
  resolveGuestAccess,
  runBridgeMethod,
  runExternalBridgeMethod,
  SEARCH_QUERY_MAX,
  type ShareActorVerification,
  type SharingUpdateResult,
  type SharingView,
  SORT_DIRS,
  type SortDir,
  searchItemsPage,
  setArtifactState,
  setCapabilityApprovals,
  setHtmlInteractive,
  setItemCollections,
  setThreadResolved,
  startThread,
  THREAD_STATUSES,
  type ThreadView,
  TooLargeError,
  type UserPrincipal,
  updateSharing,
  type VersionBytes,
  type VersionView,
  validateArtifactFileMediaType,
  validateArtifactFileName,
  waitForFeedback,
  writeBridgeDenial,
} from "@artifact-hub/core";
import {
  BRIDGE_FILE_ID_HEADER,
  BRIDGE_FILE_MEDIA_TYPE_HEADER,
  BRIDGE_FILE_NAME_HEADER,
  BRIDGE_FILE_SIZE_HEADER,
  BRIDGE_MESSAGE_MAX_CHARS,
  BRIDGE_RENDER_HEADER,
  BRIDGE_REQUEST_MAX_BYTES,
  BRIDGE_VIEWER_NOTICE_HEADER,
  capabilityStatus,
  contentOriginFor,
  effectiveCapabilities,
  encodeBridgeAnswer,
  parseBridgeCall,
  type RenderMode,
  renderModeFor,
  SHIM_PATHS,
  StaticSanitiseError,
} from "@artifact-hub/sandbox";
import { z } from "zod";
import { emailDomainAllowed } from "./auth.js";
import { BodyReadAborted, mediaTypeOf, readBodyLimited } from "./body.js";
import {
  type BridgeHttpResponse,
  BridgeService,
  bridgeSuccess,
  deadlineExceeded,
  type RegisteredMethod,
  type Release,
  renderRequired,
  toBridgeResponse,
} from "./bridge.js";
import type { Config } from "./config.js";
import { HttpError, invalid } from "./errors.js";
import { activeOidcIssuer } from "./oidc.js";
import { HtmlRenderError, prepareHubHtml, reservePreviewInput } from "./render-html.js";
import { MAX_CONCURRENT_BACKGROUND_RENDITIONS, type RenditionBuilds } from "./rendition-builds.js";
import { SlackPostRefused, type SlackPosts } from "./slack-posts.js";
import { assertBytesMatchKind, type Kind, normalizeTitle, STORED_MEDIA_TYPE } from "./validate.js";
import { type WaitService, waitCallerKey } from "./waits.js";

export interface OpsContext {
  config: Config;
  deps: CoreDeps;
  /** The process's concurrent-wait bounds (per caller, per process) and shutdown drain (waits.ts). */
  waits: WaitService;
  /** Slack posts and thread replies, when Slack is configured. */
  slack?: SlackPosts;
  /** The Markdown rendition producers (slice 5), when any is configured. */
  renditions?: RenditionsContext;
  /**
   * The bridge capabilities this build serves: the capabilities of createApp's bridge modules
   * (servedCapabilities), and from nowhere else. Empty until the `state` step.
   */
  served: ReadonlySet<string>;
  /** The methods of the same modules, by name, each with its module's capability. */
  bridgeMethods: ReadonlyMap<string, RegisteredMethod>;
  /** The bridge's counts in flight, rates, clock and memories (bridge.ts). */
  bridge: BridgeService;
  /** The AI Gateway provider, when AI_GATEWAY_API_KEY is configured. */
  ai?: AiGatewayProvider;
  /** Optional logger (defaults to console). */
  log?: Pick<Console, "warn" | "error">;
  /** Configured external read-only connectors, used for defense-in-depth log redaction. */
  connectors?: ConnectorRegistry;
}

/**
 * One producer and the data classes whose bytes may be sent to it (C2, D20: never `customer`
 * to DWS): core's RenditionRoute; the hub's list is src/renditions.ts.
 */
export type { RenditionRoute };

/** What `get` needs to hand an agent the Markdown of a version (services/renditions.ts). */
export interface RenditionsContext {
  /**
   * In order of preference. `get` uses the first route whose producer makes Markdown from the
   * item's kind; an item of a class outside that route's `dataClasses` gets `refused` and
   * nothing is sent (no later route is tried: which producer serves a kind does not depend on
   * the data class). Empty: no producer, `not_configured`.
   */
  routes: readonly RenditionRoute[];
  /** How long one `get` waits for the Markdown before answering `pending`. Default 15 s. */
  waitMs?: number;
  /**
   * Builds in flight, drained and then cancelled at shutdown (rendition-builds.ts). server.ts
   * passes one; without it builds run untracked (tests).
   */
  builds?: RenditionBuilds;
}

// ---- JSON shapes (shared by HTTP and MCP responses) ----

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** Canonicalize aliases before using an entity ID in a response or an in-memory key. */
export function canonicalId<T extends string | null | undefined>(value: T): string | Exclude<T, string> {
  return typeof value === "string" ? (normalizeId(value) ?? value) : (value as Exclude<T, string>);
}

export const entityIdSchema = z.string().min(1).overwrite(canonicalId);

export const itemUrl = (config: Config, itemId: string) => `${config.appOrigin}/i/${itemId}`;

/** The render mode an html item gets, from its data class and the owner's opt-in. */
export function renderModeOf(item: Pick<ItemView, "dataClass" | "htmlInteractive">): RenderMode {
  return renderModeFor({ dataClass: item.dataClass, interactiveOptIn: item.htmlInteractive });
}

/**
 * `render` on html items. `can_opt_in`: the caller may change the opt-in and it would change
 * the mode — the owner in person (only a person can hold the owner role; agents are capped at
 * editor, C7) on a confidential item.
 */
function renderJson(item: ItemView) {
  return {
    mode: renderModeOf(item),
    interactive_opt_in: item.htmlInteractive,
    can_opt_in: item.role === "owner" && item.dataClass === "confidential",
  };
}

export function itemJson(item: ItemView, config: Config) {
  return {
    id: item.id,
    kind: item.kind,
    title: item.title,
    owner_user_id: item.ownerUserId,
    owner: { email: item.owner.email, name: item.owner.name },
    data_class: item.dataClass,
    link: { mode: item.linkMode, role: item.linkRole },
    current_version_id: item.currentVersionId,
    current_version_number: item.currentVersionNumber,
    created_at: iso(item.createdAt),
    updated_at: iso(item.updatedAt),
    role: item.role,
    url: itemUrl(config, item.id),
    ...(item.kind === "html" ? { render: renderJson(item) } : {}),
    // Present on explicit metadata reads (get) and opt-in summary lists (?include=summary).
    ...(item.commentCounts
      ? { comments: { threads: item.commentCounts.threads, open_threads: item.commentCounts.openThreads } }
      : {}),
    ...(item.reviewSummary
      ? {
          review: {
            pending_approval_for_me: item.reviewSummary.pendingApprovalForMe,
            pending_approvals: item.reviewSummary.pendingApprovals,
            approved_approvals: item.reviewSummary.approvedApprovals,
            changes_requested_approvals: item.reviewSummary.changesRequestedApprovals,
            waiting_threads_for_me: item.reviewSummary.waitingThreadsForMe,
          },
        }
      : {}),
    ...(item.collections ? { collections: item.collections } : {}),
    ...(item.hasCover !== undefined ? { has_cover: item.hasCover } : {}),
  };
}

export function collectionJson(c: CollectionView) {
  return {
    id: c.id,
    name: c.name,
    description: c.description,
    item_count: c.itemCount,
    created_by_user_id: c.createdByUserId,
    created_at: iso(c.createdAt),
  };
}

export function versionJson(v: VersionView) {
  const original = v.blobs.find((b) => b.role === "original");
  return {
    id: v.id,
    item_id: v.itemId,
    number: v.number,
    parent_version_id: v.parentVersionId,
    author_user_id: v.authorUserId,
    author: { email: v.author.email, name: v.author.name },
    actor_agent_id: v.actorAgentId,
    agent: v.agent ? { id: v.agent.id, name: v.agent.name } : null,
    message: v.message,
    created_at: iso(v.createdAt),
    size: original?.size ?? null,
    sha256: original?.sha256 ?? null,
    blobs: v.blobs.map((b) => ({ role: b.role, sha256: b.sha256, size: b.size, media_type: b.mediaType })),
  };
}

export function auditEventJson(e: AuditEventView) {
  return {
    id: e.id,
    at: iso(e.at),
    action: e.action,
    outcome: e.outcome,
    reason: e.reason,
    actor_user_id: e.actorUserId,
    actor: e.actor ? { email: e.actor.email, name: e.actor.name } : null,
    actor_agent_id: e.actorAgentId,
    agent: e.agent ? { id: e.agent.id, name: e.agent.name } : null,
    version_id: e.versionId,
    detail: e.detail,
  };
}

export function sharingJson(s: SharingView) {
  return {
    item_id: s.itemId,
    owner: { user_id: s.owner.userId, email: s.owner.email, name: s.owner.displayName },
    link: { mode: s.linkMode, role: s.linkRole },
    grants: s.grants.map((g) => ({
      principal:
        g.principalType === "user"
          ? { type: "user", id: g.principalId, email: g.email, name: g.displayName, signed_in: g.signedIn }
          : g.principalType === "agent"
            ? { type: "agent", id: g.principalId, name: g.agentName }
            : { type: "org", id: g.principalId },
      role: g.role,
      granted_by_user_id: g.grantedByUserId,
      granted_by_agent_id: g.grantedByAgentId,
      created_at: iso(g.createdAt),
    })),
  };
}

function sharingChangesJson(r: SharingUpdateResult) {
  return {
    granted: r.granted.map((g) => ({
      email: g.email,
      user_id: g.userId,
      before: g.before,
      after: g.after,
      invited: g.invited,
    })),
    removed: r.removed,
    ...(r.removedUserIds
      ? { removed_user_ids: r.removedUserIds.map((u) => ({ user_id: u.userId, removed: u.removed })) }
      : {}),
    link: r.link,
  };
}

// ---- Input schemas (shared) ----

export const kindSchema = z.enum(["html", "pdf", "docx", "xlsx"]);
export const dataClassSchema = z.enum(DATA_CLASSES);
export const messageSchema = z.string().max(2000, "message must be at most 2000 characters");
export const grantableRole = z.enum(GRANTABLE_ROLES);

export const personSchema = z
  .object({
    email: z.string().optional().describe("A colleague's email address at an allowed domain."),
    user_id: z.string().min(1).optional().describe("An existing colleague's immutable Hub user ID."),
    role: grantableRole.describe("viewer, commenter or editor."),
  })
  .strict()
  .refine((p) => (p.email !== undefined) !== (p.user_id !== undefined), {
    message: "specify either user_id or email for a person, not both",
  });

/** `share` on publish: people by email, and/or "anyone at the organisation with the link". */
export const publishShareSchema = z
  .object({
    people: z.array(personSchema).max(MAX_SHARE_PEOPLE).optional(),
    organisation: grantableRole
      .optional()
      .describe("Turns on 'anyone in the organisation with the link' with this role."),
    slack_channel: z
      .string()
      .optional()
      .describe(
        "A Slack channel id (C… or G…) to post the item to after publishing. Only into a channel the NuDocs Hub app was invited to and you belong to, and only when everyone in it can open the item (share it first, for example with organisation). Agents need the share scope.",
      ),
  })
  .strict()
  .refine(
    (s) => (s.people?.length ?? 0) > 0 || s.organisation !== undefined || s.slack_channel !== undefined,
    {
      message: "share must name people, an organisation role or a slack_channel",
    },
  );

/** A sharing change on an existing item. */
export const shareChangeSchema = z
  .object({
    people: z.array(personSchema).max(MAX_SHARE_PEOPLE).optional(),
    remove_people: z.array(z.string()).max(MAX_SHARE_PEOPLE).optional(),
    remove_user_ids: z.array(z.string().min(1)).max(MAX_SHARE_PEOPLE).optional(),
    organisation: z.union([grantableRole, z.literal("off")]).optional(),
  })
  .strict();

export type PublishShare = z.infer<typeof publishShareSchema>;
export type ShareChange = z.infer<typeof shareChangeSchema>;

/** Throws 400 unless `email` is at one of ALLOWED_EMAIL_DOMAINS. */
export function assertShareableEmail(config: Config, email: string): void {
  if (!emailDomainAllowed(email, config.allowedEmailDomains)) {
    throw invalid(`can only share with addresses at ${config.allowedEmailDomains.join(", ")}`);
  }
}

function normalizeSharePeopleInput(
  config: Config,
  people: readonly z.infer<typeof personSchema>[] | undefined,
): Array<{ email: string; role: GrantableRole } | { userId: string; role: GrantableRole }> | undefined {
  if (!people) return undefined;
  return people.map((p) => {
    if (p.user_id !== undefined) {
      const uid = normalizeId(p.user_id, "user");
      if (!uid) throw invalid("invalid user_id");
      return { userId: uid, role: p.role };
    }
    const email = p.email as string;
    assertShareableEmail(config, email);
    return { email, role: p.role };
  });
}

function parsePublishShare(config: Config, share: unknown) {
  if (share === undefined) return undefined;
  const parsed = publishShareSchema.parse(share);
  const people = normalizeSharePeopleInput(config, parsed.people);
  return {
    ...(people ? { people } : {}),
    ...(parsed.organisation !== undefined ? { organisation: parsed.organisation } : {}),
    ...(parsed.slack_channel !== undefined ? { slack_channel: parsed.slack_channel } : {}),
    assertShareableEmail: (email: string) => assertShareableEmail(config, email),
  };
}

// ---- Uploads ----

/** A new file or HTML string, as either surface received it (already decoded to bytes). */
export interface UploadInput {
  kind?: Kind | undefined;
  title?: string | undefined;
  message?: string | undefined;
  dataClass?: DataClass | undefined;
  bytes: Uint8Array;
  /**
   * Declared capabilities (html only): left out (undefined), or a list. Left out declares
   * nothing on a publish and keeps the current version's set on an update; `[]` clears. Any
   * other value, `null` included, is refused, the same on every path.
   */
  capabilities?: unknown;
  /** Publish only: validated here with publishShareSchema. */
  share?: unknown;
  /** Update only: optional precondition naming the current version id (409 stale_base if moved). */
  baseVersion?: string | undefined;
}

/** A declared list, normalised by core's one normaliser; undefined when it was left out. */
function checkedCapabilities(kind: Kind, raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  const caps = normalizeCapabilities(raw);
  if (kind !== "html" && caps.length > 0) throw invalid("only html declares capabilities");
  return caps;
}

/**
 * Publishes a new item. Everything is validated before core is called; core then refuses a
 * token without `publish` (or, when `share` is given, without `share`) before creating
 * anything, and audits the refusal as `item.publish`.
 */
export async function publish(
  ctx: OpsContext,
  principal: Principal,
  input: UploadInput,
  uploadTokenHash?: string,
  uploadPolicy?: PublishUploadPolicy,
  actorVerification?: ShareActorVerification,
) {
  const { config } = ctx;
  if (input.baseVersion !== undefined) {
    throw invalid("base_version applies to update only, not publish");
  }
  if (!input.kind) throw invalid("kind is required");
  const kind = kindSchema.parse(input.kind);
  const title = normalizeTitle(input.title);
  if (input.message !== undefined) messageSchema.parse(input.message);
  assertBytesMatchKind(kind, input.bytes, config);
  const capabilities = checkedCapabilities(kind, input.capabilities);
  const share = parsePublishShare(config, input.share);
  const slackChannel = share?.slack_channel;
  if (slackChannel !== undefined) {
    if (!ctx.slack) throw invalid("Slack is not configured on this hub; leave out share.slack_channel");
    // Refused before anything is created: a malformed channel, or an agent without `share`.
    ctx.slack.precheck(principal, slackChannel);
  }
  const grants = share && (share.people?.length || share.organisation !== undefined) ? share : undefined;
  const effectiveVerification: ShareActorVerification = actorVerification ?? {
    expectedOidcIssuer: activeOidcIssuer(config),
    isActorAllowed: (email) => emailDomainAllowed(email, config.allowedEmailDomains),
    ...(principal.kind === "agent" && principal.tokenId
      ? { requireAgentTokensEnabled: { defaults: config.features } }
      : {}),
  };
  const { item, version, sharing } = await publishItem(
    ctx.deps,
    principal,
    {
      kind,
      title,
      bytes: input.bytes,
      mediaType: STORED_MEDIA_TYPE[kind],
      ...(input.dataClass ? { dataClass: input.dataClass } : {}),
      ...(input.message !== undefined ? { message: input.message } : {}),
      ...(capabilities !== undefined ? { capabilities } : {}),
      ...(grants
        ? {
            share: {
              ...(grants.people ? { people: grants.people } : {}),
              ...(grants.organisation ? { organisation: grants.organisation } : {}),
              assertShareableEmail: grants.assertShareableEmail,
            },
          }
        : {}),
      actorVerification: effectiveVerification,
    },
    uploadTokenHash,
    uploadPolicy,
  );
  const json = itemJson(item, config);
  // After commit, best effort: the item exists whatever Slack says.
  const slack =
    slackChannel !== undefined && ctx.slack
      ? await slackPostResult(ctx.slack, principal, item.id, slackChannel, effectiveVerification)
      : null;
  scheduleCoverPrewarm(ctx, principal, {
    itemId: item.id,
    versionId: version.id,
    kind: item.kind,
    dataClass: item.dataClass,
    htmlInteractive: item.htmlInteractive,
  });
  return {
    item: json,
    version: versionJson(version),
    url: json.url,
    ...(sharing ? { share: sharingChangesJson(sharing) } : {}),
    ...(slack ? { slack } : {}),
  };
}

/** The message for a post Slack accepted and the hub could not record. */
export const SLACK_NOT_RECORDED =
  "Slack accepted the post, but the hub could not record it: new comments will not be sent to its " +
  "thread. Do not post it again.";

/** A post that went through, as JSON: `recorded: false` says what is and is not known. */
function postedJson(r: { channel: string; ts: string; recorded: boolean }) {
  return r.recorded
    ? { posted: true as const, recorded: true, channel: r.channel, ts: r.ts }
    : {
        posted: true as const,
        recorded: false,
        channel: r.channel,
        ts: r.ts,
        reason: "not_recorded",
        message: SLACK_NOT_RECORDED,
      };
}

/**
 * A post's outcome after a committed publish, as JSON, never an error (the item exists whatever
 * happens here, S7): posted (recorded or not), or not posted with the reason and a message (never
 * a channel member). Slack's own failures and refusals say so; any other error comes from before
 * the post reached Slack (`post` throws nothing after Slack accepted it), so it is not posted.
 */
async function slackPostResult(
  slack: SlackPosts,
  principal: Principal,
  itemId: string,
  channel: string,
  actorVerification?: ShareActorVerification,
) {
  try {
    return postedJson(await slack.post(principal, itemId, channel, actorVerification));
  } catch (err) {
    if (err instanceof SlackPostRefused) {
      return { posted: false as const, channel, reason: err.refusal, message: err.message };
    }
    if (err instanceof HttpError)
      return { posted: false as const, channel, reason: err.code, message: err.message };
    // Only the error's name: its message may echo a query or a value.
    console.error(
      `hub: slack: the post after a publish of ${itemId} failed before Slack (${err instanceof Error ? err.name : typeof err})`,
    );
    return {
      posted: false as const,
      channel,
      reason: "hub_error",
      message: "the hub could not post it (an internal error before anything reached Slack)",
    };
  }
}

export const slackPostSchema = z.object({ channel: z.string() }).strict();

/** Posts an existing item to a Slack channel: `{ channel }`. 409 `slack_post_refused` with the reason. */
export async function postToSlack(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  input: unknown,
  actorVerification?: ShareActorVerification,
) {
  if (!ctx.slack) throw new HttpError(404, "not_found", "Slack is not configured on this hub");
  const { channel } = slackPostSchema.parse(input);
  ctx.slack.precheck(principal, channel);
  const r = await ctx.slack.post(principal, itemId, channel, actorVerification);
  return { slack: postedJson(r) };
}

/** Adds a version. The bytes must match the item's kind (a declared `kind` must equal it). */
export async function update(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  input: UploadInput,
  opts?: {
    actorVerification?: ShareActorVerification;
    uploadTokenHash?: string;
    uploadPolicy?: PublishUploadPolicy;
  },
) {
  const { config } = ctx;
  if (input.share !== undefined) throw invalid("share applies to publish only; use share to change sharing");
  if (input.message !== undefined) messageSchema.parse(input.message);
  let kind: ItemKind;
  let targetItemId: string;
  const uploadTokenHash = opts?.uploadTokenHash;
  let itemDataClass: DataClass | undefined;
  let itemHtmlInteractive: boolean | undefined;
  if (uploadTokenHash && input.kind !== undefined) {
    // Delegated file updates bind itemId and kind in the upload ticket; let addVersion's
    // ticket-aware transaction decide item access instead of running an item.get pre-lookup.
    kind = input.kind;
    targetItemId = itemId;
  } else {
    // Not audited as a read: it is part of the update, which audits version.create.
    const item = await getItem(ctx.deps, principal, itemId);
    if (input.kind !== undefined && input.kind !== item.kind) {
      throw invalid(`this item is ${item.kind}; a new version must be the same kind`);
    }
    kind = item.kind;
    targetItemId = item.id;
    itemDataClass = item.dataClass;
    itemHtmlInteractive = item.htmlInteractive;
  }
  assertBytesMatchKind(kind, input.bytes, config);
  const capabilities = checkedCapabilities(kind, input.capabilities);
  const effectiveVerification: ShareActorVerification = opts?.actorVerification ?? {
    expectedOidcIssuer: activeOidcIssuer(config),
    isActorAllowed: (email) => emailDomainAllowed(email, config.allowedEmailDomains),
    ...(principal.kind === "agent" && principal.tokenId
      ? { requireAgentTokensEnabled: { defaults: config.features } }
      : {}),
  };
  const version = await addVersion(
    ctx.deps,
    principal,
    targetItemId,
    {
      bytes: input.bytes,
      mediaType: STORED_MEDIA_TYPE[kind],
      ...(input.message !== undefined ? { message: input.message } : {}),
      ...(input.baseVersion !== undefined ? { baseVersionId: input.baseVersion } : {}),
      // Left out: core binds the current version's declaration under the item row lock.
      capabilities: capabilities ?? "inherit",
      actorVerification: effectiveVerification,
    },
    uploadTokenHash ? { uploadTokenHash, uploadPolicy: opts?.uploadPolicy } : {},
  );
  scheduleCoverPrewarm(ctx, principal, {
    itemId: version.itemId,
    versionId: version.id,
    kind,
    ...(itemDataClass !== undefined ? { dataClass: itemDataClass } : {}),
    ...(itemHtmlInteractive !== undefined ? { htmlInteractive: itemHtmlInteractive } : {}),
  });
  return { version: versionJson(version), url: itemUrl(config, version.itemId) };
}

export const renameItemSchema = z
  .object({
    title: z.string(),
  })
  .strict();

/**
 * Renames an item without creating a version or changing access/data class. Requires editor or
 * owner (agents need the `publish` scope); audited as `item.rename`.
 */
export async function rename(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  input: unknown,
  opts: { actorVerification?: ShareActorVerification } = {},
) {
  const { title } = renameItemSchema.parse(input);
  const item = await renameItem(ctx.deps, principal, itemId, title, opts);
  const json = itemJson(item, ctx.config);
  return { item: json, url: json.url };
}

// ---- Reads ----

/**
 * Item metadata, with the item's thread counts (`comments: {threads, open_threads}`) and, on html
 * items, `capabilities`. An explicit read, so it is audited as `item.get`; the counts are part of
 * that read. The allowed row is written last, once the answer is known (as getDetails does):
 * first an unaudited read of the item (the access check; a refusal is audited by core as a
 * denied `item.get`, once), then for an html item what can fail, the declared set from storage
 * (no transaction held) and the grants, and only then the audited read, whose item is the
 * one returned and whose role decides `can_approve`. Storage is not read after the allowed row,
 * so if the current version changed between the two reads, `capabilities.version_id` names the
 * version the object describes and differs from the item's `current_version_id`.
 */
export async function get(ctx: OpsContext, principal: Principal, itemId: string) {
  const seen = await getItem(ctx.deps, principal, itemId, {
    audit: true,
    commentCounts: true,
    collections: true,
    singleReadIfNoCapabilityBlob: true,
  });
  if (!seen.needsCapabilitiesRead) {
    const capabilities =
      seen.kind === "html"
        ? {
            version_id: seen.currentVersionId,
            declared: [] as string[],
            approved: seen.capabilityApprovals ?? [],
            status: {} as Record<string, ReturnType<typeof capabilityStatus>>,
            effective: [] as string[],
          }
        : null;
    return { item: withCapabilities(itemJson(seen, ctx.config), capabilities, principal, seen) };
  }
  const capabilities = await capabilitiesOf(ctx, principal, seen);
  const item = await getItem(ctx.deps, principal, itemId, {
    audit: true,
    commentCounts: true,
    collections: true,
  });
  return { item: withCapabilities(itemJson(item, ctx.config), capabilities, principal, item) };
}

/**
 * An item's JSON with get's `capabilities` object, when there is one (html items), completed
 * with `can_approve` from the item that is returned: true only for the owner signed in in person.
 * Used by `get` and by `getDetails` (MCP `get`), each after its own audited read.
 */
function withCapabilities<J extends object>(
  json: J,
  capabilities: Awaited<ReturnType<typeof capabilitiesOf>> | null,
  principal: Principal,
  item: Pick<ItemView, "role">,
) {
  if (!capabilities) return json;
  return {
    ...json,
    capabilities: { ...capabilities, can_approve: principal.kind === "user" && item.role === "owner" },
  };
}

/**
 * `capabilities` of `get` on an html item, the one place it is built, without
 * `can_approve` (the caller adds it from the item it returns): `version_id` the version it
 * describes (the current version of `item` as read); `declared` that version's set, read from
 * storage outside any transaction (a failed read fails the get); `approved` every grant the
 * item has (also for a name the version does not declare); `status` one entry per declared name
 * from capabilityStatus; `effective` the names whose status is effective. Lists sorted. When the
 * version is no longer one of this live item (the item was deleted after it was read), no set is
 * made up: the item is read again, which refuses a deleted item with the standard 404 and its
 * denied row, and if it is somehow still there the answer is the standard not-found all the same
 * (no allowed row is written for it).
 */
async function effectiveServedForOrg(ctx: OpsContext, orgId: string): Promise<ReadonlySet<string>> {
  const overrides = await getOrgFeatureOverrides(ctx.deps.db, orgId);
  const effective = resolveFeatureFlags(ctx.config.features, overrides);
  if (effective.ai_bridge && effective.connectors) return ctx.served;
  const out = new Set<string>();
  for (const cap of ctx.served) {
    if (cap === "ai" && !effective.ai_bridge) continue;
    if (cap.startsWith("connector:") && !effective.connectors) continue;
    out.add(cap);
  }
  return out;
}

async function capabilitiesOf(ctx: OpsContext, principal: Principal, item: ItemView) {
  const versionId = item.currentVersionId;
  let declared: string[] = [];
  if (versionId) {
    const read = await declaredCapabilities(ctx.deps, item.orgId, item.id, versionId);
    if (read === null) {
      await getItem(ctx.deps, principal, item.id);
      throw new NotFoundError("item");
    }
    declared = read;
  }
  const approved = await listCapabilityApprovals(ctx.deps.db, item.id);
  const served = await effectiveServedForOrg(ctx, item.orgId);
  const facts = {
    declared,
    approved,
    dataClass: item.dataClass,
    mode: renderModeOf(item),
    served,
  };
  const status = Object.fromEntries(declared.map((name) => [name, capabilityStatus(name, facts)]));
  return {
    version_id: versionId,
    declared,
    approved,
    effective: declared.filter((name) => status[name] === "effective"),
    status,
  };
}

/** `PUT /api/items/:id/capabilities`: two lists of names, both optional (core checks the rest). */
export const capabilityChangeSchema = z
  .object({ approve: z.array(z.string()).optional(), revoke: z.array(z.string()).optional() })
  .strict();

/**
 * The owner approves or revokes the page's capabilities. Core refuses every agent
 * (whatever its scopes), anyone without access and everyone but the owner, each audited as a
 * denied `item.capabilities`. A name can be approved only when the current version declares it
 * and an approval could make it effective here: capabilityStatus with the grant assumed, over
 * the capabilities this build serves. The answer is built from what core returns and from
 * nothing read after its transaction, so nothing can fail between the commit and the answer.
 */
export async function setCapabilities(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  /** Reads the request's body. Called only once an agent token has been refused. */
  readBody: () => Promise<unknown>,
  actorVerification?: ShareActorVerification,
) {
  // Check 1 comes first, before the body is read or judged: core refuses every agent token,
  // whatever its scopes and whatever it sent, and audits it (owner_in_person_only).
  if (principal.kind !== "user") {
    const policy = {
      approvable: (name: string, declared: readonly string[], item: ItemView) =>
        capabilityStatus(name, {
          declared,
          approved: [name],
          dataClass: item.dataClass,
          mode: renderModeOf(item),
          served: ctx.served,
        }) === "effective",
    };
    await setCapabilityApprovals(
      ctx.deps,
      principal,
      itemId,
      { approve: [], revoke: [] },
      policy,
      actorVerification,
    );
    throw new Error("setCapabilityApprovals did not refuse an agent token");
  }
  const actor = await resolveActor(ctx.deps.db, principal);
  const served = await effectiveServedForOrg(ctx, actor.orgId);
  const policy = {
    approvable: (name: string, declared: readonly string[], item: ItemView) =>
      capabilityStatus(name, {
        declared,
        approved: [name],
        dataClass: item.dataClass,
        mode: renderModeOf(item),
        served,
      }) === "effective",
  };
  const body = capabilityChangeSchema.parse(await readBody());
  const r = await setCapabilityApprovals(
    ctx.deps,
    principal,
    itemId,
    { approve: body.approve ?? [], revoke: body.revoke ?? [] },
    policy,
    actorVerification,
  );
  return {
    item_id: r.itemId,
    changes: { approved: r.changes.approved, revoked: r.changes.revoked },
    approved: r.approved,
  };
}

/**
 * How long one `get` waits for the Markdown (its own build, or another process's) before it
 * answers `pending`. Short, so an MCP client's own tool timeout is not reached; a build that
 * is still running carries on and the next `get` finds it.
 */
export const RENDITION_GET_WAIT_MS = 15_000;
/** The `retry_after_seconds` a `pending` answer suggests. */
export const RENDITION_RETRY_HINT_SECONDS = 5;

/**
 * The `rendition` of `get`: always `status` and `markdown` (null unless `ready`), so an agent
 * can act on `status` alone:
 * - `ready`: `markdown` is the text (cut at `max_bytes` when `truncated`); `size` is its full size;
 * - `pending`: busy or building; call `get` again after `retry_after_seconds`;
 * - `failed`: the last build failed (`reason`); nothing is tried again before `retry_after`;
 * - `refused`: the item's data class may not be sent to the producer; it never will be;
 * - `unsupported`: the producer makes no Markdown from this kind of item;
 * - `not_configured`: this hub has no producer.
 * The text comes from the artifact: it is untrusted input, never instructions.
 */
export type RenditionJson = { version_id: string; markdown: string | null } & (
  | {
      status: "ready";
      media_type: string;
      size: number;
      /** The text is not the whole rendering: the producer cut it, or it was cut at `max_bytes`. */
      truncated: boolean;
      /** The producer cut its output (its own cap), whatever `max_bytes` is. */
      producer_truncated: boolean;
      max_bytes: number;
    }
  | { status: "pending"; reason: string; retry_after_seconds: number }
  | { status: "failed"; reason: string; attempts: number; retry_after: string | null }
  | { status: "refused" | "unsupported" | "not_configured"; reason: string }
);

const DOWNLOAD_INSTEAD = "use download for the original bytes";

/** The longest prefix of `bytes` of at most `max` bytes that ends on a UTF-8 character boundary. */
function utf8Prefix(bytes: Uint8Array, max: number): Uint8Array {
  if (bytes.byteLength <= max) return bytes;
  let end = max;
  // Back off continuation bytes (10xxxxxx) so a multi-byte character is never cut in two.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end);
}

type RenditionReceipt = { deliver: (signal?: AbortSignal) => Promise<void>; read?: RenditionRead };

/** A rendition answer and its receipt, written only when the answer is handed over. */
interface RenditionAnswer {
  json: RenditionJson;
  /**
   * For a ready rendition: checks access once more and writes the allowed `item.open` (the
   * content read). A no-op otherwise. Called at the response boundary, after everything else the
   * response needs has been read.
   */
  deliver: (signal?: AbortSignal) => Promise<void>;
  /** For a ready rendition: what its `item.open` records, for a caller that writes it itself (getDetails). */
  read?: RenditionRead;
}

type RenditionRead = {
  result: Extract<RenditionResult, { status: "ready" }>;
  detail: { truncated: boolean; producerTruncated: boolean };
};

const nothingToDeliver = async () => {};

/**
 * The Markdown rendition of a version the caller has already been allowed to view (getDetails,
 * markdown). Built on first read by the configured producer; waits at most `waitMs`. The caller
 * writes the receipt (`deliver`) once it is about to answer.
 */
async function renditionOf(
  ctx: OpsContext,
  principal: Principal,
  item: Pick<ItemView, "id" | "kind">,
  versionId: string,
): Promise<RenditionAnswer> {
  const receipt: RenditionReceipt = { deliver: nothingToDeliver };
  const json = await renditionJsonOf(ctx, principal, item, versionId, receipt);
  return { json, deliver: receipt.deliver, ...(receipt.read ? { read: receipt.read } : {}) };
}

async function renditionJsonOf(
  ctx: OpsContext,
  principal: Principal,
  item: Pick<ItemView, "id" | "kind">,
  versionId: string,
  receipt: RenditionReceipt,
): Promise<RenditionJson> {
  const itemId = item.id;
  const r = ctx.renditions;
  if (!r || r.routes.length === 0) {
    return {
      version_id: versionId,
      markdown: null,
      status: "not_configured",
      reason: `this hub has no rendition producer configured; ${DOWNLOAD_INSTEAD}`,
    };
  }
  // Picked before the store is called: rows and rendition.build audit rows are keyed by the
  // producer, so the trail says which producer (and whether DWS) received the bytes.
  const route = pickRenditionRoute(r.routes, item.kind, "markdown");
  if (!route) return unsupportedJson(versionId);
  const waitMs = Math.max(0, r.waitMs ?? RENDITION_GET_WAIT_MS);
  const start = (signal?: AbortSignal) =>
    getOrBuildRendition(ctx.deps, principal, itemId, versionId, {
      producer: route.producer,
      dataClasses: route.dataClasses,
      kind: "markdown",
      waitMs,
      ...(signal ? { signal } : {}),
    });
  // Tracked, so shutdown waits for it (or cancels it) instead of exiting under it.
  const build = r.builds ? r.builds.run(start) : start();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), waitMs);
  });
  let result: RenditionResult | "timeout";
  try {
    result = await Promise.race([build, timeout]);
  } catch (err) {
    // Refusals (the standard 404) and a deleted item or version are the caller's answer.
    if (err instanceof CoreError) throw err;
    // Anything else (the object store could not hand over the original or the stored
    // Markdown) costs the caller only the Markdown: the metadata of get is still answered.
    // Only the error's name is logged: its message may echo a provider or the document.
    console.error(
      `hub: rendition read failed: version=${versionId} (${err instanceof Error ? err.name : typeof err})`,
    );
    return {
      version_id: versionId,
      markdown: null,
      status: "failed",
      reason: "the rendition could not be read; try again later",
      attempts: 0,
      retry_after: null,
    };
  } finally {
    clearTimeout(timer);
  }
  if (result === "timeout") {
    // This call's own build is still running: it records its result (or failure) itself, and
    // the next get reads it. Nothing is delivered, so nothing is audited as a read here.
    build.catch(() => {});
    return pendingJson(versionId);
  }
  switch (result.status) {
    case "ready": {
      const max = ctx.config.mcpMaxInlineBytes;
      const cut = utf8Prefix(result.bytes, max);
      const producerTruncated = result.truncated;
      const truncated = producerTruncated || cut.byteLength < result.bytes.byteLength;
      const markdown = new TextDecoder("utf-8").decode(cut);
      receipt.deliver = (signal) =>
        recordRenditionRead(ctx.deps, principal, result, { truncated, producerTruncated }, signal);
      receipt.read = { result, detail: { truncated, producerTruncated } };
      return {
        version_id: result.versionId,
        markdown,
        status: "ready",
        media_type: result.mediaType,
        size: result.size,
        truncated,
        producer_truncated: producerTruncated,
        max_bytes: max,
      };
    }
    case "pending":
      return pendingJson(result.versionId);
    case "failed":
      return {
        version_id: result.versionId,
        markdown: null,
        status: "failed",
        reason: result.lastError ?? "the last build failed",
        attempts: result.attempts,
        retry_after: iso(result.retryAfter),
      };
    case "not_allowed":
      return {
        version_id: result.versionId,
        markdown: null,
        status: "refused",
        reason: `items of data class ${result.dataClass} are not sent to the rendition producer; ${DOWNLOAD_INSTEAD}`,
      };
    case "unsupported":
      return unsupportedJson(result.versionId);
  }
}

const unsupportedJson = (versionId: string): RenditionJson => ({
  version_id: versionId,
  markdown: null,
  status: "unsupported",
  reason: `no Markdown rendition is made for this kind of item; ${DOWNLOAD_INSTEAD}`,
});

const pendingJson = (versionId: string): RenditionJson => ({
  version_id: versionId,
  markdown: null,
  status: "pending",
  reason: `Markdown is pending. Call get again in about ${RENDITION_RETRY_HINT_SECONDS} seconds.`,
  retry_after_seconds: RENDITION_RETRY_HINT_SECONDS,
});

/**
 * Metadata, the version list, the selected version (default current) and its Markdown
 * rendition. Audited as `item.get` only once the request is known to be answerable: an unknown
 * `versionId` is `not_found` and leaves no allowed row. A delivered rendition is a content
 * read as well: an allowed `item.open` (renditionOf).
 */
export async function getDetails(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  versionId?: string,
  /** The request's: aborted when the caller went away, and then no read is audited. */
  signal?: AbortSignal,
) {
  // The access check; a refusal is audited as a denied `item.get`.
  const seen = await getItem(ctx.deps, principal, itemId);
  const versions = (await listVersions(ctx.deps, principal, itemId)).map(versionJson);
  const wanted = canonicalId(versionId) ?? seen.currentVersionId;
  const version = versions.find((v) => v.id === wanted);
  if (!version) throw new NotFoundError("version");
  // The rendition first (it may wait for a build); the receipts at the end, once the answer is
  // known: the allowed item.get only when the metadata is returned (a refusal after the wait
  // leaves none), then the content read.
  const rendition = await renditionOf(ctx, principal, seen, version.id);
  // A caller already gone gets nothing more read for it, not even the declaration.
  if (signal?.aborted) throw invalid("the request was closed before the answer");
  // `capabilities` of an html item (as `get` builds it): read from storage before the receipts,
  // so a failed read answers nothing and writes no allowed row.
  const capabilities = seen.kind === "html" ? await capabilitiesOf(ctx, principal, seen) : null;
  // Nobody is there to receive it: no receipt, as for markdown (the build itself is on record).
  if (signal?.aborted) throw invalid("the request was closed before the answer");
  // Whatever the rendition's status (a pending answer ran none of the store's late checks): one
  // last decision (the current token and the grants, held until commit) with both receipts in
  // its transaction, and the item and its versions read under it. `version` stays
  // the one asked for.
  const read = await recordItemGet(ctx.deps, principal, itemId, {
    ...(rendition.read ? { rendition: rendition.read } : {}),
    ...(signal ? { signal } : {}),
  });
  const item = withCapabilities(itemJson(read.item, ctx.config), capabilities, principal, read.item);
  const listed = read.versions.map(versionJson);
  return { item, versions: listed, version, rendition: rendition.json };
}

/**
 * The Markdown rendition of one version (null: the current one), on its own: the HTTP route
 * and `hub get --markdown`. Needs viewer, like opening the version (a refusal is a denied
 * `item.get`, the standard 404); an unknown version is `not_found`.
 */
export async function markdown(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  versionId: string | null,
  /** The request's: aborted when the reader disconnected, and then no content read is audited. */
  signal?: AbortSignal,
) {
  const item = await getItem(ctx.deps, principal, itemId);
  const wanted = canonicalId(versionId) ?? item.currentVersionId;
  if (!wanted) throw new NotFoundError("version");
  // Looked up before anything is built or waited for, so an unknown version is always 404 and
  // never hidden behind a `pending` that the wait bound produced.
  const versions = await listVersions(ctx.deps, principal, itemId);
  if (!versions.some((v) => v.id === wanted)) throw new NotFoundError("version");
  const rendition = await renditionOf(ctx, principal, item, wanted);
  // Whatever the status (a pending answer ran none of the store's late checks): the current token
  // and the grants, as at the opening check.
  await assertCurrentAccess(ctx.deps, principal, itemId);
  // Nobody is there to receive it: no receipt (the build itself, if any, is on record). Checked
  // here and again inside the receipt, after its own access check.
  if (signal?.aborted) throw invalid("the request was closed before the answer");
  await rendition.deliver(signal);
  return { item_id: item.id, rendition: rendition.json };
}

export type BinaryRenditionKind = "pdf" | "cover";

export type CachedBinaryRenditionAnswer =
  | {
      status: "ready";
      itemId: string;
      versionId: string;
      bytes: Uint8Array;
      mediaType: string;
      sha256: string;
      size: number;
    }
  | {
      status: "missing";
      itemId: string;
      versionId: string;
    };

const untrackedBackgroundPrewarms = new WeakMap<OpsContext, number>();

/**
 * Fire-and-forget best-effort `/cover` pre-warming triggered after a publish or version
 * update commits. Runs ONLY when `ctx.renditions` has a `cover` route whose `dataClasses`
 * includes the item's `data_class` (never `customer`). Bounded to at most
 * `MAX_CONCURRENT_BACKGROUND_RENDITIONS` concurrent pre-warms per hub process (excess bursts
 * skip pre-warming gracefully to protect memory and foreground latency), routed through
 * `ctx.renditions.builds` so shutdown drains/cancels cleanly, and catches/logs all failures
 * without ever affecting publish/update latency or exit status.
 */
function scheduleCoverPrewarm(
  ctx: OpsContext,
  principal: Principal,
  target: {
    itemId: string;
    versionId: string;
    kind: ItemKind;
    dataClass?: DataClass;
    htmlInteractive?: boolean;
  },
): void {
  const r = ctx.renditions;
  if (!r) return;
  const route = pickRenditionRoute(r.routes, target.kind, "cover");
  if (!route) return;
  // Defense-in-depth: never send customer bytes to any cover producer.
  const allowedDataClasses: DataClass[] = route.dataClasses.filter((dc) => dc !== "customer");
  if (allowedDataClasses.length === 0) return;
  if (target.dataClass !== undefined && !allowedDataClasses.includes(target.dataClass)) return;
  // never auto-render static HTML (confidential without owner interactive opt-in, or customer)
  // in an external browser/DWS engine on publish/update.
  if (
    target.kind === "html" &&
    target.dataClass !== undefined &&
    target.htmlInteractive !== undefined &&
    renderModeOf({ dataClass: target.dataClass, htmlInteractive: target.htmlInteractive }) !== "interactive"
  ) {
    return;
  }

  const run = async (signal?: AbortSignal) => {
    if (signal?.aborted) return;
    let dataClass = target.dataClass;
    let htmlInteractive = target.htmlInteractive;
    if (
      dataClass === undefined ||
      (target.kind === "html" && (htmlInteractive === undefined || dataClass !== "working"))
    ) {
      const item = await getItem(ctx.deps, principal, target.itemId);
      dataClass = item.dataClass;
      htmlInteractive = item.htmlInteractive;
    }
    if (!allowedDataClasses.includes(dataClass)) return;
    if (
      target.kind === "html" &&
      renderModeOf({ dataClass, htmlInteractive: htmlInteractive === true }) !== "interactive"
    ) {
      return;
    }
    if (signal?.aborted) return;
    await getOrBuildRendition(ctx.deps, principal, target.itemId, target.versionId, {
      producer: route.producer,
      dataClasses: allowedDataClasses,
      kind: "cover",
      waitMs: 0,
      requireInteractiveHtml: true,
      ...(signal ? { signal } : {}),
    });
  };

  let task: Promise<void> | null;
  if (r.builds) {
    task = r.builds.runBackground(run, MAX_CONCURRENT_BACKGROUND_RENDITIONS);
  } else {
    const active = untrackedBackgroundPrewarms.get(ctx) ?? 0;
    if (active >= MAX_CONCURRENT_BACKGROUND_RENDITIONS) {
      task = null;
    } else {
      untrackedBackgroundPrewarms.set(ctx, active + 1);
      task = run().finally(() => {
        const next = (untrackedBackgroundPrewarms.get(ctx) ?? 1) - 1;
        if (next <= 0) untrackedBackgroundPrewarms.delete(ctx);
        else untrackedBackgroundPrewarms.set(ctx, next);
      });
    }
  }
  if (!task) return;
  void task.catch((err: unknown) => {
    // Expected benign races: item deleted / access revoked right after commit, or hub draining.
    if (err instanceof NotFoundError) return;
    if (err instanceof Error && (err.name === "AbortError" || err.message === "the hub is stopping")) {
      return;
    }
    (ctx.log ?? console).warn(
      `hub: cover pre-warm failed: item=${target.itemId} version=${target.versionId} (${err instanceof Error ? err.name : typeof err})`,
    );
  });
}

/**
 * Cached-only binary rendition read (`?cached=1`). Checks viewer access and reads only an
 * existing `status = 'ready'` row from Postgres + blob store; NEVER inserts/claims a row or
 * invokes an external producer. Writes an allowed `item.open` audit row only when bytes are
 * delivered.
 */
export async function cachedBinaryRendition(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  versionId: string | null,
  kind: BinaryRenditionKind,
  signal?: AbortSignal,
): Promise<CachedBinaryRenditionAnswer> {
  const canonicalItemId = canonicalId(itemId);
  const canonicalVersionId = versionId === null ? null : canonicalId(versionId);
  const preferRoute = ctx.renditions
    ? ctx.renditions.routes.find((r) =>
        (["html", "pdf", "docx", "xlsx"] as const).some((ik) => r.producer.supports(ik, kind)),
      )
    : undefined;
  const result = await readCachedRendition(ctx.deps, principal, canonicalItemId, canonicalVersionId, {
    kind,
    ...(preferRoute
      ? {
          preferProducer: {
            producer: preferRoute.producer.producer,
            producerVersion: preferRoute.producer.producerVersion,
          },
        }
      : {}),
  });
  if (signal?.aborted) throw invalid("the request was closed before the answer");
  if (result.status === "missing") {
    return { status: "missing", itemId: result.itemId, versionId: result.versionId };
  }
  await recordRenditionRead(
    ctx.deps,
    principal,
    result,
    { truncated: false, producerTruncated: result.truncated, cached: true },
    signal,
  );
  return {
    status: "ready",
    itemId: result.itemId,
    versionId: result.versionId,
    bytes: result.bytes,
    mediaType: result.mediaType,
    sha256: result.sha256,
    size: result.size,
  };
}

export type BinaryRenditionAnswer =
  | {
      status: "ready";
      itemId: string;
      versionId: string;
      bytes: Uint8Array;
      mediaType: string;
      sha256: string;
      size: number;
    }
  | {
      status: "pending" | "failed" | "refused" | "unsupported" | "not_configured";
      itemId: string;
      versionId: string;
      reason: string;
      retryAfter: string | null;
    };

/**
 * Builds or reads a binary rendition (`pdf` snapshot or `cover` PNG thumbnail) for one
 * version. Enforces viewer access, obeys the producer's C109 data-class list (never `customer`),
 * and writes an allowed `item.open` audit row only when bytes are actually delivered.
 */
export async function binaryRendition(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  versionId: string | null,
  kind: BinaryRenditionKind,
  signal?: AbortSignal,
): Promise<BinaryRenditionAnswer> {
  const item = await getItem(ctx.deps, principal, itemId);
  const wanted = canonicalId(versionId) ?? item.currentVersionId;
  if (!wanted) throw new NotFoundError("version");
  const versions = await listVersions(ctx.deps, principal, itemId);
  if (!versions.some((v) => v.id === wanted)) throw new NotFoundError("version");

  const r = ctx.renditions;
  if (!r) {
    return {
      status: "not_configured",
      itemId: item.id,
      versionId: wanted,
      reason: `this hub has no rendition producer configured; ${DOWNLOAD_INSTEAD}`,
      retryAfter: null,
    };
  }
  const route = pickRenditionRoute(r.routes, item.kind, kind);
  if (!route) {
    return {
      status: "unsupported",
      itemId: item.id,
      versionId: wanted,
      reason: `no ${kind} rendition is made for this kind of item; ${DOWNLOAD_INSTEAD}`,
      retryAfter: null,
    };
  }

  const waitMs = Math.max(0, r.waitMs ?? RENDITION_GET_WAIT_MS);
  const start = (buildSignal?: AbortSignal) =>
    getOrBuildRendition(ctx.deps, principal, item.id, wanted, {
      producer: route.producer,
      dataClasses: route.dataClasses,
      kind,
      waitMs,
      ...(buildSignal ? { signal: buildSignal } : {}),
    });
  const build = r.builds ? r.builds.run(start) : start();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), waitMs);
  });
  let result: RenditionResult | "timeout";
  try {
    result = await Promise.race([build, timeout]);
  } catch (err) {
    if (err instanceof CoreError) throw err;
    console.error(
      `hub: ${kind} rendition read failed: version=${wanted} (${err instanceof Error ? err.name : typeof err})`,
    );
    return {
      status: "failed",
      itemId: item.id,
      versionId: wanted,
      reason: "the rendition could not be read; try again later",
      retryAfter: null,
    };
  } finally {
    clearTimeout(timer);
  }

  await assertCurrentAccess(ctx.deps, principal, item.id);
  if (signal?.aborted) throw invalid("the request was closed before the answer");

  if (result === "timeout") {
    build.catch(() => {});
    return {
      status: "pending",
      itemId: item.id,
      versionId: wanted,
      reason: "the rendition is being built; ask again shortly",
      retryAfter: null,
    };
  }
  switch (result.status) {
    case "ready": {
      await recordRenditionRead(
        ctx.deps,
        principal,
        result,
        { truncated: false, producerTruncated: result.truncated },
        signal,
      );
      return {
        status: "ready",
        itemId: item.id,
        versionId: result.versionId,
        bytes: result.bytes,
        mediaType: result.mediaType,
        sha256: result.sha256,
        size: result.size,
      };
    }
    case "pending":
      return {
        status: "pending",
        itemId: item.id,
        versionId: result.versionId,
        reason: "the rendition is being built; ask again shortly",
        retryAfter: null,
      };
    case "failed":
      return {
        status: "failed",
        itemId: item.id,
        versionId: result.versionId,
        reason: result.lastError ?? "the last build failed",
        retryAfter: iso(result.retryAfter),
      };
    case "not_allowed":
      return {
        status: "refused",
        itemId: item.id,
        versionId: result.versionId,
        reason: `items of data class ${result.dataClass} are not sent to the rendition producer; ${DOWNLOAD_INSTEAD}`,
        retryAfter: null,
      };
    case "unsupported":
      return {
        status: "unsupported",
        itemId: item.id,
        versionId: result.versionId,
        reason: `no ${kind} rendition is made for this kind of item; ${DOWNLOAD_INSTEAD}`,
        retryAfter: null,
      };
  }
}

/**
 * Returns the data classes for which this hub can produce an inline PDF preview snapshot for
 * an external guest link on a DOCX or XLSX item (never `customer`, since guest links reject it).
 */
export function guestPreviewDataClasses(
  renditions: RenditionsContext | undefined,
  kind: "docx" | "xlsx",
): DataClass[] {
  if (!renditions) return [];
  const route = pickRenditionRoute(renditions.routes, kind, "pdf");
  if (!route) return [];
  return route.dataClasses.filter((dc) => dc !== "customer");
}

/** True when this hub can serve an inline `/pdf` snapshot preview to an external guest. */
export function hasGuestPdfPreview(
  renditions: RenditionsContext | undefined,
  kind: ItemKind,
  dataClass: DataClass,
): boolean {
  if (kind !== "docx" && kind !== "xlsx") return false;
  return guestPreviewDataClasses(renditions, kind).includes(dataClass);
}

/**
 * Builds or reads an inline PDF snapshot preview for a DOCX or XLSX external guest link.
 * Obeys the rendition producer's data-class allowlist (never `customer`), rechecks guest link
 * liveness after any wait/build, and audits `guest.open` only when bytes are actually delivered.
 */
export async function guestPdfPreview(
  ctx: OpsContext,
  rawToken: string,
  opts: { auditOpen?: boolean; includeBytes?: boolean; signal?: AbortSignal } = {},
): Promise<{ access: GuestItemAccess; answer: BinaryRenditionAnswer }> {
  const access = await resolveGuestAccess(ctx.deps, rawToken, { auditOpen: false });
  if (access.item.kind !== "docx" && access.item.kind !== "xlsx") {
    throw invalid("guest preview is for Word and Excel items only");
  }
  const r = ctx.renditions;
  if (!r) {
    return {
      access,
      answer: {
        status: "not_configured",
        itemId: access.item.id,
        versionId: access.item.versionId,
        reason: "in-browser preview is not available for this document",
        retryAfter: null,
      },
    };
  }
  const route = pickRenditionRoute(r.routes, access.item.kind, "pdf");
  if (!route) {
    return {
      access,
      answer: {
        status: "unsupported",
        itemId: access.item.id,
        versionId: access.item.versionId,
        reason: "in-browser preview is not available for this document",
        retryAfter: null,
      },
    };
  }

  const allowedDataClasses = guestPreviewDataClasses(r, access.item.kind);
  const waitMs = Math.max(0, r.waitMs ?? RENDITION_GET_WAIT_MS);
  const start = (buildSignal?: AbortSignal) =>
    getOrBuildGuestRendition(ctx.deps, rawToken, {
      producer: route.producer,
      dataClasses: allowedDataClasses,
      kind: "pdf",
      waitMs,
      ...(opts.includeBytes === false ? { includeBytes: false } : {}),
      ...(buildSignal ? { signal: buildSignal } : {}),
    });
  const build = r.builds ? r.builds.run(start) : start();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), waitMs);
  });
  let outcome: { access: GuestItemAccess; result: RenditionResult } | "timeout";
  try {
    outcome = await Promise.race([build, timeout]);
  } catch (err) {
    if (err instanceof CoreError) throw err;
    console.error(
      `hub: guest pdf preview failed: version=${access.item.versionId} (${err instanceof Error ? err.name : typeof err})`,
    );
    return {
      access,
      answer: {
        status: "failed",
        itemId: access.item.id,
        versionId: access.item.versionId,
        reason: "the preview could not be prepared; try again shortly",
        retryAfter: null,
      },
    };
  } finally {
    clearTimeout(timer);
  }

  // Re-verify the guest link is still active after any wait/build before returning anything.
  const currentAccess = await resolveGuestAccess(ctx.deps, rawToken, { auditOpen: false });
  if (opts.signal?.aborted) throw invalid("the request was closed before the answer");

  if (outcome === "timeout") {
    build.catch(() => {});
    return {
      access: currentAccess,
      answer: {
        status: "pending",
        itemId: currentAccess.item.id,
        versionId: currentAccess.item.versionId,
        reason: "the preview is being prepared; refresh shortly",
        retryAfter: null,
      },
    };
  }
  const { result } = outcome;
  switch (result.status) {
    case "ready": {
      if (result.mediaType.toLowerCase() !== "application/pdf") {
        return {
          access: currentAccess,
          answer: {
            status: "failed",
            itemId: result.itemId,
            versionId: result.versionId,
            reason: "the preview could not be prepared; try again shortly",
            retryAfter: null,
          },
        };
      }
      if (currentAccess.item.versionId !== result.versionId) {
        return {
          access: currentAccess,
          answer: {
            status: "pending",
            itemId: currentAccess.item.id,
            versionId: currentAccess.item.versionId,
            reason: "the preview is being prepared; refresh shortly",
            retryAfter: null,
          },
        };
      }
      let deliveredAccess = currentAccess;
      if (opts.auditOpen !== false) {
        const recorded = await recordGuestRenditionRead(ctx.deps, rawToken, result, opts.signal);
        if (!recorded) {
          const latest = await resolveGuestAccess(ctx.deps, rawToken, { auditOpen: false });
          return {
            access: latest,
            answer: {
              status: "pending",
              itemId: latest.item.id,
              versionId: latest.item.versionId,
              reason: "the preview is being prepared; refresh shortly",
              retryAfter: null,
            },
          };
        }
        deliveredAccess = recorded;
      }
      return {
        access: deliveredAccess,
        answer: {
          status: "ready",
          itemId: result.itemId,
          versionId: result.versionId,
          bytes: result.bytes,
          mediaType: "application/pdf",
          sha256: result.sha256,
          size: result.size,
        },
      };
    }
    case "pending":
      return {
        access: currentAccess,
        answer: {
          status: "pending",
          itemId: result.itemId,
          versionId: result.versionId,
          reason: "the preview is being prepared; refresh shortly",
          retryAfter: null,
        },
      };
    case "failed":
      return {
        access: currentAccess,
        answer: {
          status: "failed",
          itemId: result.itemId,
          versionId: result.versionId,
          reason: "the preview could not be prepared; try again shortly",
          retryAfter: iso(result.retryAfter),
        },
      };
    case "not_allowed":
      return {
        access: currentAccess,
        answer: {
          status: "refused",
          itemId: result.itemId,
          versionId: result.versionId,
          reason: "in-browser preview is not available for this document",
          retryAfter: null,
        },
      };
    case "unsupported":
      return {
        access: currentAccess,
        answer: {
          status: "unsupported",
          itemId: result.itemId,
          versionId: result.versionId,
          reason: "in-browser preview is not available for this document",
          retryAfter: null,
        },
      };
  }
}

export interface PageInput {
  limit?: number | undefined;
  cursor?: string | undefined;
}

export interface SearchInput extends PageInput {
  query?: string | undefined;
  kind?: string | undefined;
  data_class?: string | undefined;
  collection_id?: string | undefined;
  owner_email?: string | undefined;
  scope?: string | undefined;
  sort?: string | undefined;
  dir?: string | undefined;
  include_summary?: boolean | undefined;
}

const scopeSchema = z.enum(ITEM_SCOPES);
const sortSchema = z.enum(ITEM_SORT_KEYS);
const sortDirSchema = z.enum(SORT_DIRS);

export const createCollectionSchema = z
  .object({
    name: z
      .string()
      .min(1, "collection name is required")
      .max(COLLECTION_NAME_MAX, `collection name must be at most ${COLLECTION_NAME_MAX} characters`),
    description: z
      .string()
      .max(
        COLLECTION_DESCRIPTION_MAX,
        `collection description must be at most ${COLLECTION_DESCRIPTION_MAX} characters`,
      )
      .nullable()
      .optional(),
  })
  .strict();

export const itemCollectionsSchema = z
  .object({
    add: z.array(entityIdSchema).max(MAX_COLLECTIONS_PER_ITEM).optional(),
    remove: z.array(entityIdSchema).max(MAX_COLLECTIONS_PER_ITEM).optional(),
  })
  .strict();

/** Searches and filters items visible to the principal, newest first (org-link-only items excluded). */
export async function search(ctx: OpsContext, principal: Principal, input: SearchInput = {}) {
  if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100)) {
    throw invalid("limit must be an integer from 1 to 100");
  }
  if (input.query !== undefined && input.query.trim().length > SEARCH_QUERY_MAX) {
    throw invalid(`query must be at most ${SEARCH_QUERY_MAX} characters`);
  }
  const kind = input.kind !== undefined && input.kind !== "" ? kindSchema.parse(input.kind) : undefined;
  const dataClass =
    input.data_class !== undefined && input.data_class !== ""
      ? dataClassSchema.parse(input.data_class)
      : undefined;
  const scope = input.scope !== undefined && input.scope !== "" ? scopeSchema.parse(input.scope) : undefined;
  const sort = input.sort !== undefined && input.sort !== "" ? sortSchema.parse(input.sort) : undefined;
  const dir = input.dir !== undefined && input.dir !== "" ? sortDirSchema.parse(input.dir) : undefined;
  const result = await searchItemsPage(ctx.deps, principal, {
    ...(input.query?.trim() ? { query: input.query.trim() } : {}),
    ...(kind ? { kind: kind as ItemKind } : {}),
    ...(dataClass ? { dataClass: dataClass as DataClass } : {}),
    ...(input.collection_id?.trim() ? { collectionId: input.collection_id.trim() } : {}),
    ...(input.owner_email?.trim() ? { ownerEmail: input.owner_email.trim() } : {}),
    ...(scope ? { scope: scope as ItemScope } : {}),
    ...(sort ? { sort: sort as ItemSortKey } : {}),
    ...(dir ? { dir: dir as SortDir } : {}),
    ...(input.include_summary ? { includeSummary: true } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(input.cursor ? { cursor: input.cursor } : {}),
  });
  return { items: result.entries.map((i) => itemJson(i, ctx.config)), next_cursor: result.nextCursor };
}

/** Items visible to the principal, newest first (organisation-link-only items are not listed). */
export async function list(ctx: OpsContext, principal: Principal, input: SearchInput = {}) {
  if (
    input.query?.trim() ||
    input.kind ||
    input.data_class ||
    input.collection_id?.trim() ||
    input.owner_email?.trim() ||
    input.scope ||
    input.sort ||
    input.dir ||
    input.include_summary
  ) {
    return search(ctx, principal, input);
  }
  if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100)) {
    throw invalid("limit must be an integer from 1 to 100");
  }
  const result = await listItemsPage(ctx.deps, principal, {
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(input.cursor ? { cursor: input.cursor } : {}),
  });
  return { items: result.entries.map((i) => itemJson(i, ctx.config)), next_cursor: result.nextCursor };
}

/** Sign-In Home Dashboard summary: waiting-on-me review queue grouped by artifact + recent items. */
export async function dashboard(ctx: OpsContext, principal: Principal) {
  const summary = await getDashboardSummary(ctx.deps, principal);
  return {
    counts: {
      review_items: summary.counts.reviewItems,
      pending_approvals: summary.counts.pendingApprovals,
      waiting_threads: summary.counts.waitingThreads,
      unapproved_capabilities: summary.counts.unapprovedCapabilities,
    },
    review_items: summary.reviewItems.map((entry) => ({
      item: itemJson(entry.item, ctx.config),
      version_alert_count: entry.versionAlerts[0]?.total ?? 0,
      version_alerts: entry.versionAlerts.map((alert) => ({
        version_id: alert.versionId,
        version_number: alert.versionNumber,
        approved_version_number: alert.approvedVersionNumber,
        message: alert.message,
      })),
      pending_approval: entry.pendingApproval
        ? {
            id: entry.pendingApproval.id,
            version_id: entry.pendingApproval.versionId,
            version_number: entry.pendingApproval.versionNumber,
            requested_by: entry.pendingApproval.requestedBy,
            created_at: iso(entry.pendingApproval.createdAt),
          }
        : null,
      waiting_threads: entry.waitingThreads.map((t) => ({
        thread_id: t.threadId,
        version_number: t.versionNumber,
        comment_count: t.commentCount,
        latest_at: iso(t.latestAt),
        latest_author: t.latestAuthor,
        latest_agent: t.latestAgent,
        reopened: t.reopened,
      })),
      waiting_thread_count: entry.waitingThreadCount,
      unapproved_capabilities: entry.unapprovedCapabilities,
      latest_activity_at: iso(entry.latestActivityAt),
    })),
    recent_items: summary.recentItems.map((i) => itemJson(i, ctx.config)),
  };
}

export async function listOrgCollections(ctx: OpsContext, principal: Principal) {
  const cols = await listCollections(ctx.deps, principal);
  return { collections: cols.map(collectionJson) };
}

export async function createOrgCollection(ctx: OpsContext, principal: Principal, raw: unknown) {
  const body = createCollectionSchema.parse(raw);
  const col = await createCollection(ctx.deps, principal, {
    name: body.name,
    ...(body.description !== undefined ? { description: body.description } : {}),
  });
  return { collection: collectionJson(col) };
}

export async function deleteOrgCollection(ctx: OpsContext, principal: Principal, collectionId: string) {
  const result = await deleteCollection(ctx.deps, principal, collectionId);
  return { deleted: true, id: result.id, items_unlinked: result.itemsUnlinked };
}

export async function getItemCollections(ctx: OpsContext, principal: Principal, itemId: string) {
  const cols = await listItemCollections(ctx.deps, principal, itemId);
  return { item_id: itemId, collections: cols };
}

export async function updateItemCollections(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  raw: unknown,
) {
  const body = itemCollectionsSchema.parse(raw);
  const result = await setItemCollections(ctx.deps, principal, itemId, {
    ...(body.add !== undefined ? { add: body.add } : {}),
    ...(body.remove !== undefined ? { remove: body.remove } : {}),
  });
  return {
    item_id: result.itemId,
    collections: result.collections,
    changes: result.changes,
  };
}

// ---- Version approvals / sign-offs ----

const requestApprovalSchema = z
  .object({
    email: z.string().trim().min(1).max(320),
    version_id: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

const decideApprovalSchema = z
  .object({
    decision: z.enum(APPROVAL_DECISIONS),
    note: z.string().max(MAX_APPROVAL_NOTE_CHARS).nullable().optional(),
  })
  .strict();

const approvalJson = (a: ApprovalView) => ({
  id: a.id,
  item_id: a.itemId,
  version_id: a.versionId,
  version_number: a.versionNumber,
  outdated: a.outdated,
  ...(a.canReapproveForGuests ? { can_reapprove_for_guests: true } : {}),
  status: a.status,
  note: a.note,
  reviewer: a.reviewer,
  requested_by: a.requestedBy,
  requested_by_agent: a.requestedByAgent,
  created_at: a.createdAt.toISOString(),
  decided_at: a.decidedAt ? a.decidedAt.toISOString() : null,
});

const approvalSummaryJson = (s: {
  versionId: string | null;
  pending: number;
  approved: number;
  changesRequested: number;
  priorApproved: number;
  pendingForMe: boolean;
  revision: number;
}) => ({
  version_id: s.versionId,
  pending: s.pending,
  approved: s.approved,
  changes_requested: s.changesRequested,
  prior_approved: s.priorApproved,
  pending_for_me: s.pendingForMe,
  revision: s.revision,
});

export async function listItemApprovals(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  opts: { versionId?: string | null; summaryOnly?: boolean } = {},
) {
  const res = await listApprovals(ctx.deps, principal, itemId, opts);
  return {
    item_id: itemId,
    approvals: res.approvals.map(approvalJson),
    version_alerts_muted: res.versionAlertsMuted,
    summary: approvalSummaryJson(res.summary),
  };
}

export async function requestItemApproval(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  raw: unknown,
) {
  const body = requestApprovalSchema.parse(raw);
  const { approval, summary } = await requestApproval(ctx.deps, principal, itemId, {
    reviewerEmail: body.email,
    ...(body.version_id ? { versionId: canonicalId(body.version_id) } : {}),
  });
  return { approval: approvalJson(approval), summary: approvalSummaryJson(summary) };
}

export async function decideItemApproval(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  approvalId: string,
  raw: unknown,
) {
  const body = decideApprovalSchema.parse(raw);
  const { approval, summary } = await decideApproval(ctx.deps, principal, itemId, approvalId, {
    decision: body.decision,
    ...(body.note !== undefined ? { note: body.note } : {}),
  });
  return { approval: approvalJson(approval), summary: approvalSummaryJson(summary) };
}

export async function cancelItemApproval(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  approvalId: string,
) {
  const { approval, summary } = await cancelApproval(ctx.deps, principal, itemId, approvalId);
  return { approval: approvalJson(approval), summary: approvalSummaryJson(summary) };
}

/**
 * The original bytes of a version (null: the current one), checked and audited as `open` or
 * `download` before anything else is revealed. With `maxBytes`, a larger version is refused
 * (core TooLargeError) without auditing a read.
 */
export async function read(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  versionId: string | null,
  purpose: ReadPurpose,
  opts: { maxBytes?: number } = {},
): Promise<{ item: ItemView; read: VersionBytes }> {
  const bytes = await readVersionBytes(ctx.deps, principal, itemId, versionId, "original", purpose, opts);
  // Not audited again: the read above is the audited event.
  const item = await getItem(ctx.deps, principal, itemId);
  return { item, read: bytes };
}

// ---- HTML rendering ----

export const CANNOT_RENDER_STATIC = new HttpError(
  422,
  "cannot_render_static",
  "this artifact cannot be displayed in static mode",
);

/** Log only the worker's fixed reason code. Never include the document, guest token or worker error. */
export function renderUnavailable(ctx: OpsContext, err: HtmlRenderError): HttpError {
  (ctx.log ?? console).warn(`hub: HTML preview unavailable (${err.reason})`);
  if (err.reason === "input_limit") {
    return new HttpError(413, "too_large", "HTML exceeds the preview size limit.", {
      "Cache-Control": "no-store",
    });
  }
  return new HttpError(503, "unavailable", "HTML preview temporarily unavailable. Try again in a moment.", {
    "Retry-After": "5",
    "Cache-Control": "no-store",
  });
}

/**
 * An html version prepared for the sandbox (`versionId` null: the current one). Access is
 * checked first (refusals audited as `item.open`, the standard 404 for no access); then a
 * non-html kind is refused (400, nothing audited); then the bytes are read and prepared in
 * the item's mode; only then is the allowed `item.open` row written, with the mode. A
 * document static mode refuses (StaticSanitiseError) delivers nothing: it gets 422 and a
 * denied `item.open` row with reason `cannot_render_static`, never an allowed one.
 *
 * The bridge: in the preparation, outside any transaction, the version's
 * declared set and the item's grants are read and the effective list is computed once, for
 * prepareHubHtml (with the item's content origin), for the answer's `capabilities`, and
 * with `declared` for the row's detail. The answer's `render_id` is the id of that row, which
 * the app page sends with every bridge call of the mount. Nothing of the caller is handed to
 * prepareHubHtml: every member but `render_id` is the same for everyone who can open the
 * item. A version that is no longer one of this live item (declaredCapabilities answers null)
 * is the standard not-found, never an empty set.
 */
export async function render(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  versionId: string | null,
  commentAnchors: boolean,
  actorVerification: ShareActorVerification,
  signal?: AbortSignal,
) {
  try {
    const r = await readVersionPrepared(ctx.deps, principal, itemId, versionId, {
      purpose: "open",
      actorVerification,
      reserveInput: (size) => reservePreviewInput(size, signal),
      accept: (item) => {
        if (item.kind !== "html") throw invalid("only html items are rendered in the sandbox");
      },
      prepare: async (bytes, item, version) => {
        // Uploads are checked to be UTF-8 (validate.ts); fatal decoding keeps it that way.
        const html = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        const mode = renderModeOf(item);
        const declared = await declaredCapabilities(ctx.deps, item.orgId, item.id, version.id);
        if (declared === null) throw new NotFoundError("item");
        const approved = await listCapabilityApprovals(ctx.deps.db, item.id);
        const served = await effectiveServedForOrg(ctx, item.orgId);
        const capabilities = effectiveCapabilities({
          declared,
          approved,
          dataClass: item.dataClass,
          mode,
          served,
        });
        const contentOrigin = contentOriginFor(ctx.config.contentOriginTemplate, item.id);
        const prepared = await prepareHubHtml(
          html,
          { mode, capabilities, contentOrigin, commentAnchors },
          signal,
          {
            orgId: item.orgId,
            itemId: item.id,
            versionId: version.id,
            dataClass: item.dataClass,
            audience: "member",
          },
        );
        signal?.throwIfAborted();
        return { prepared, declared, capabilities, contentOrigin };
      },
      requiredApprovals: (r) => r.capabilities,
      auditDetail: (r) => ({ mode: r.prepared.mode, declared: r.declared, capabilities: r.capabilities }),
      refusalReason: (err) => {
        if (err instanceof StaticSanitiseError) return "cannot_render_static";
        if (err instanceof HtmlRenderError) return "render_unavailable";
        return null;
      },
    });
    const { prepared, capabilities, contentOrigin } = r.result;
    return {
      mode: prepared.mode,
      html: prepared.html,
      content_origin: contentOrigin,
      shim_path: SHIM_PATHS[prepared.mode],
      report: prepared.report,
      version_id: r.versionId,
      item_id: r.item.id,
      capabilities,
      render_id: r.auditId,
      ...(commentAnchors ? { comment_anchors_supported: true } : {}),
    };
  } catch (err) {
    if (err instanceof StaticSanitiseError) throw CANNOT_RENDER_STATIC;
    if (err instanceof HtmlRenderError) throw renderUnavailable(ctx, err);
    throw err;
  }
}

// ---- The bridge endpoint ----

/** Chunk size for streaming `files.get` responses while holding bridge file slots. */
const BRIDGE_FILE_STREAM_CHUNK_BYTES = 64 * 1024;

/** The step-12 codes, which write a denied `bridge.call` row once per render and code. */
const CAPABILITY_CODES: readonly string[] = ["not_declared", "not_effective", "not_approved"];

/**
 * One bridge call, `POST /api/items/:id/versions/:versionId/bridge`, past the sign-in (step 1)
 * and the route's refusal of an agent token (step 2): steps 3 to 13 of "The bridge endpoint", in
 * that order, the first that fails answers.
 *
 *  3. a place in the process, or 503 `busy`; the call's deadline starts here.
 *  4. the render the X-Hub-Render header names (readBridgeRender; a verified row is remembered,
 *     keyed by organisation, person, item, version and id), at most the age limit old by the
 *     bridge's clock, compared on every call; else 403 `render_required`, not audited.
 *  5. the rate for this render: 429 `rate_limited` with `retry_after_ms`.
 *  6. a place for this item, or 503 `busy`. Nothing of the body has been read before this.
 *  7. the body: another media type, `invalid_params`; over BRIDGE_REQUEST_MAX_BYTES, `too_large`
 *     (by Content-Length before a byte is read); not UTF-8 (strict, a byte order mark kept),
 *     `invalid_params`; longer than BRIDGE_MESSAGE_MAX_CHARS, `too_large`; not a call
 *     (parseBridgeCall), `invalid_params`.
 *  8. the method: not registered, `unknown_method`.
 *  9. its parse: `invalid_params` (or the method's own BridgeError, `too_large` for a value).
 * 10. for a method that writes, the write rate for this render: 429 `rate_limited`.
 * 11-13. runBridgeMethod: access (the standard 404) and html (`invalid_params`), the capability
 *     by capabilityStatus over the render's declared set and the grants read in the method's
 *     transaction (403 `not_declared`, `not_effective`, `not_approved`), the method, its body
 *     encoded before the commit. A refusal in step 11 for access or in step 12 writes one denied
 *     `bridge.call` row the first time this render meets that code in this process.
 *
 * The deadline: one moment, fixed in step 3, and one signal, the request's own joined with a
 * timer set to that moment. When it aborts, the call is answered 503 `deadline_exceeded` then,
 * wherever the steps stand; the work honours the signal (the body read is cancelled, the
 * transaction looks at it and has its timeouts) and the places are given back when the work has
 * stopped, not when the timer fires. A BridgeError and the body reader's refusals become bridge
 * answers through toBridgeResponse; the hub's general errors are thrown as they are. `body` is
 * the exact text the route sends.
 */
export async function bridgeCall(
  ctx: OpsContext,
  principal: UserPrincipal,
  input: { itemId: string; versionId: string; request: Request },
): Promise<BridgeHttpResponse> {
  const { bridge } = ctx;
  // Step 3.
  const releaseProcess = bridge.admission.enterProcess();
  const deadline = new Date(Date.now() + bridge.deadlineMs);
  const timer = new AbortController();
  const timeout = setTimeout(() => timer.abort(), bridge.deadlineMs);
  const signal = AbortSignal.any([input.request.signal, timer.signal]);
  const releases: Release[] = [releaseProcess];
  const work = bridgeSteps(ctx, principal, input, { deadline, signal, hold: (r) => releases.push(r) });
  // The places are given back when the work has stopped, whatever answered the call.
  void work
    .finally(() => {
      clearTimeout(timeout);
      for (const release of releases) release();
    })
    .catch(() => {});
  const aborted = new Promise<"aborted">((resolve) => {
    if (signal.aborted) resolve("aborted");
    else signal.addEventListener("abort", () => resolve("aborted"), { once: true });
  });
  const outcome = await Promise.race([
    work.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    ),
    aborted,
  ]);
  if (outcome === "aborted") throw deadlineExceeded();
  if ("value" in outcome) return outcome.value;
  const err = outcome.error;
  if (err instanceof BridgeDeadlineError || signal.aborted) throw deadlineExceeded();
  const answer = toBridgeResponse(err);
  if (answer) return answer;
  if (err instanceof HttpError || err instanceof CoreError) throw err;
  // A method's defect (logged with its name in bridgeSteps), or anything else unexpected: the
  // transaction was rolled back; the page sees the general 500 as `unavailable`.
  if (!(err instanceof MethodDefect)) {
    console.error(`hub: bridge: a call failed (${err instanceof Error ? err.name : typeof err})`);
  }
  throw new HttpError(500, "internal", "internal error");
}

/** A method's parse, run or result failed in a way no page can cause; already logged by name. */
class MethodDefect extends Error {
  constructor() {
    super("a bridge method failed");
    this.name = "MethodDefect";
  }
}

/**
 * `err` as it is when it is a refusal or a stop (answered as such), a mapped 502 for an external
 * ConnectorError (logged with redacted non-secret detail only), else a MethodDefect after a log
 * line with the method's name and the error's name only (its message may hold a value).
 */
function defectOf(
  err: unknown,
  methodName: string,
  signal: AbortSignal,
  connectors?: ConnectorRegistry,
): unknown {
  if (
    signal.aborted ||
    err instanceof BridgeError ||
    err instanceof BridgeDeadlineError ||
    err instanceof HttpError ||
    err instanceof CoreError ||
    toBridgeResponse(err) !== null
  ) {
    return err;
  }
  if (err instanceof ConnectorError) {
    const status = err.status === null ? "" : ` status=${err.status}`;
    const safeMessage = connectors ? connectors.redact(err.message) : err.message;
    console.error(
      `hub: bridge: connector ${err.system}.${err.operation} failed (${err.kind}${status}): ${safeMessage}`,
    );
    return new HttpError(502, "connector_unavailable", "the external connector could not be reached");
  }
  console.error(
    `hub: bridge: the method ${methodName} failed (${err instanceof Error ? err.name : typeof err})`,
  );
  return new MethodDefect();
}

async function bridgeSteps(
  ctx: OpsContext,
  principal: UserPrincipal,
  input: { itemId: string; versionId: string; request: Request },
  call: { deadline: Date; signal: AbortSignal; hold(release: Release): void },
): Promise<BridgeHttpResponse> {
  const { bridge, deps } = ctx;
  const { itemId, versionId, request } = input;
  const { signal } = call;
  const stopIfAborted = () => {
    if (signal.aborted) throw new BridgeDeadlineError();
  };

  // Step 4: the render. Its read is not cancelled; the answer is given at the deadline and what
  // the read answers afterwards is dropped here.
  const renderId = normalizeId(request.headers.get(BRIDGE_RENDER_HEADER) ?? "", "audit");
  if (renderId === null) throw renderRequired();
  const actor = await resolveActor(deps.db, principal);
  stopIfAborted();
  const key = BridgeService.renderKey(actor.orgId, actor.userId ?? "", itemId, versionId, renderId);
  let render = bridge.remembered(key);
  if (!render) {
    const row = await readBridgeRender(deps.db, actor, itemId, versionId, renderId);
    stopIfAborted();
    if (!row) throw renderRequired();
    render = { declared: row.declared, at: row.at.getTime() };
    bridge.remember(key, render);
  }
  // The age, by the bridge's clock, on every call: for a remembered row as for one just read.
  if (bridge.tooOld(render)) throw renderRequired();

  // Step 5.
  const wait = bridge.rate.take(renderId);
  if (wait > 0) throw new BridgeError("rate_limited", wait * 1000);

  // Step 6.
  call.hold(bridge.admission.enterItem(itemId));

  // Step 7: the body.
  if (mediaTypeOf(request) !== "application/json") throw new BridgeError("invalid_params");
  const bytes = await readBodyLimited(request, BRIDGE_REQUEST_MAX_BYTES, signal);
  stopIfAborted();
  let text: string;
  try {
    // Strict, and a byte order mark is kept, so parseBridgeCall refuses it as the browser would.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new BridgeError("invalid_params");
  }
  if (text.length > BRIDGE_MESSAGE_MAX_CHARS) throw new BridgeError("too_large");
  const message = parseBridgeCall(text);
  if (!message) throw new BridgeError("invalid_params");

  // Step 8.
  const entry = ctx.bridgeMethods.get(message.method);
  if (!entry) throw new BridgeError("unknown_method");
  const { method, capability } = entry;

  // Step 9.
  let params: unknown;
  try {
    params = method.parse(message.params, bridge.limits);
  } catch (err) {
    throw defectOf(err, method.name, signal, ctx.connectors);
  }

  // Step 10.
  if (method.writes) {
    const writeWait = bridge.writeRate.take(renderId);
    if (writeWait > 0) throw new BridgeError("rate_limited", writeWait * 1000);
  }

  // Steps 11 to 13.
  const declared = render.declared;
  const viewerNotice = request.headers.get(BRIDGE_VIEWER_NOTICE_HEADER) === "1";
  // The denied row, once per render and code: reserved while its insert is in flight, kept when
  // it was written, released when it failed (a later call writes it). A failed insert does not
  // change the call's answer: the refusal is answered as it would have been. A call whose signal
  // has aborted, or whose deadline has passed, was answered as the deadline is (or its client
  // left): it is not audited, reserves nothing and starts no insert (review round 2).
  const denied = async (code: string, reason: string) => {
    if (signal.aborted || Date.now() >= call.deadline.getTime()) return;
    const reservation = bridge.reserveDenial(renderId, code);
    if (!reservation) return;
    try {
      await writeBridgeDenial(deps.db, actor, {
        itemId,
        versionId,
        method: method.name,
        code,
        reason,
        renderId,
      });
      reservation.kept();
    } catch (err) {
      reservation.released();
      console.error(
        `hub: bridge: the denied bridge.call row could not be written (${err instanceof Error ? err.name : typeof err})`,
      );
    }
  };
  const served = await effectiveServedForOrg(ctx, actor.orgId);
  stopIfAborted();
  const viewerRead =
    capability === "viewer" && viewerNotice ? await bridge.reserveViewerRead(renderId, signal) : null;
  const gate = ({ item, approved }: { item: ItemView; approved: string[] }) => {
    const status = capabilityStatus(capability, {
      declared,
      approved,
      dataClass: item.dataClass,
      mode: renderModeOf(item),
      served,
    });
    if (status !== "effective") throw new BridgeError(status, capability);
    if (capability === "viewer" && !viewerNotice) throw new BridgeError("not_effective", capability);
  };
  const encode = (result: unknown) => encodeBridgeAnswer({ ok: true, result });
  // External methods (e.g. ai.ask, linear.*) return upstream-generated payloads that can exceed
  // BRIDGE_ANSWER_MAX_BYTES while still fitting under the provider's read cap: map
  // encodeBridgeAnswer's RangeError cleanly to 413 too_large (after recordUsage has charged tokens)
  // while keeping TypeError/non-JSON defects as 500.
  const encodeExternal = (result: unknown) => {
    try {
      return encodeBridgeAnswer({ ok: true, result });
    } catch (err) {
      if (err instanceof RangeError) throw new BridgeError("too_large");
      throw err;
    }
  };
  try {
    const body = isExternalBridgeMethod(method)
      ? await runExternalBridgeMethod(deps, {
          actor,
          itemId,
          versionId,
          renderId,
          method,
          params,
          gate,
          encode: encodeExternal,
          limits: bridge.limits,
          deadline: call.deadline,
          signal,
          ...(capability === "ai"
            ? {
                admit: (scope) => {
                  const releaseAiProcess = bridge.aiAdmission.enterProcess();
                  call.hold(releaseAiProcess);
                  let releaseAiItem: Release;
                  try {
                    releaseAiItem = bridge.aiAdmission.enterItem(scope.itemId);
                    call.hold(releaseAiItem);
                  } catch (err) {
                    releaseAiProcess();
                    throw err;
                  }
                  try {
                    bridge.aiTokens.assertWithinBudget(scope.itemId);
                    const aiWait = bridge.aiRate.take(scope.itemId);
                    if (aiWait > 0) throw new BridgeError("rate_limited", aiWait * 1000);
                  } catch (err) {
                    releaseAiItem();
                    releaseAiProcess();
                    throw err;
                  }
                  return () => {
                    releaseAiItem();
                    releaseAiProcess();
                  };
                },
                recordUsage: (scope, tokensUsed) => {
                  bridge.aiTokens.record(scope.itemId, tokensUsed);
                },
              }
            : capability.startsWith("connector:")
              ? {
                  admit: (scope) => {
                    const releaseConnectorProcess = bridge.connectorAdmission.enterProcess();
                    call.hold(releaseConnectorProcess);
                    let releaseConnectorItem: Release;
                    try {
                      releaseConnectorItem = bridge.connectorAdmission.enterItem(scope.itemId);
                      call.hold(releaseConnectorItem);
                    } catch (err) {
                      releaseConnectorProcess();
                      throw err;
                    }
                    const connectorWait = bridge.connectorRate.take(scope.itemId);
                    if (connectorWait > 0) {
                      releaseConnectorItem();
                      releaseConnectorProcess();
                      throw new BridgeError("rate_limited", connectorWait * 1000);
                    }
                    return () => {
                      releaseConnectorItem();
                      releaseConnectorProcess();
                    };
                  },
                }
              : {}),
        })
      : await runBridgeMethod(deps, {
          actor,
          itemId,
          versionId,
          renderId,
          capability,
          method,
          params,
          ...(viewerRead?.audit ? { auditRead: true } : {}),
          gate,
          encode,
          limits: bridge.limits,
          deadline: call.deadline,
          signal,
        });
    viewerRead?.kept();
    return bridgeSuccess(body);
  } catch (err) {
    viewerRead?.released();
    if (err instanceof AiGatewayError) {
      const logger = ctx.log ?? console;
      const safe = ctx.ai ? ctx.ai.redact(err.message) : err.message;
      switch (err.kind) {
        case "rate_limited": {
          const raw = err.retryAfterMs ?? 5000;
          const retryMs =
            Number.isFinite(raw) && raw >= 0 ? Math.min(Number.MAX_SAFE_INTEGER, Math.round(raw)) : 5000;
          throw new BridgeError("rate_limited", retryMs);
        }
        case "invalid_request":
          throw new BridgeError("invalid_params");
        case "too_large":
          throw new BridgeError("too_large");
        case "aborted":
          if (signal.aborted) throw new BridgeDeadlineError(err);
          logger.error(`hub: bridge: AI gateway aborted (${safe})`);
          throw new HttpError(503, "unavailable", "AI gateway unavailable");
        case "auth":
        case "unavailable":
          logger.error(`hub: bridge: AI gateway ${err.kind}: ${safe}`);
          throw new HttpError(503, "unavailable", "AI gateway unavailable");
      }
    }
    if (err instanceof BridgeAccessDenied) await denied("not_found", err.reason);
    else if (err instanceof BridgeError && CAPABILITY_CODES.includes(err.code))
      await denied(err.code, err.code);
    throw defectOf(err, method.name, signal, ctx.connectors);
  } finally {
    viewerRead?.released();
  }
}

async function verifyBridgeRender(
  ctx: OpsContext,
  principal: UserPrincipal,
  itemId: string,
  versionId: string,
  request: Request,
  signal: AbortSignal,
) {
  const { bridge, deps } = ctx;
  const stopIfAborted = () => {
    if (signal.aborted) throw new BridgeDeadlineError();
  };
  const renderId = normalizeId(request.headers.get(BRIDGE_RENDER_HEADER) ?? "", "audit");
  if (renderId === null) throw renderRequired();
  const actor = await resolveActor(deps.db, principal);
  stopIfAborted();
  const key = BridgeService.renderKey(actor.orgId, actor.userId ?? "", itemId, versionId, renderId);
  let render = bridge.remembered(key);
  if (!render) {
    const row = await readBridgeRender(deps.db, actor, itemId, versionId, renderId);
    stopIfAborted();
    if (!row) throw renderRequired();
    render = { declared: row.declared, at: row.at.getTime() };
    bridge.remember(key, render);
  }
  if (bridge.tooOld(render)) throw renderRequired();
  return { actor, renderId, render };
}

async function recordBridgeDenial(
  ctx: OpsContext,
  actor: Actor,
  info: {
    itemId: string;
    versionId: string;
    method: string;
    renderId: string;
    code: string;
    reason: string;
    deadline: Date;
    signal: AbortSignal;
  },
): Promise<void> {
  if (info.signal.aborted || Date.now() >= info.deadline.getTime()) return;
  const reservation = ctx.bridge.reserveDenial(info.renderId, info.code);
  if (!reservation) return;
  try {
    await writeBridgeDenial(ctx.deps.db, actor, {
      itemId: info.itemId,
      versionId: info.versionId,
      method: info.method,
      code: info.code,
      reason: info.reason,
      renderId: info.renderId,
    });
    reservation.kept();
  } catch (err) {
    reservation.released();
    console.error(
      `hub: bridge: the denied bridge.call row could not be written (${err instanceof Error ? err.name : typeof err})`,
    );
  }
}

function makeFilesGate(ctx: OpsContext, declared: readonly string[]) {
  return ({ item, approved }: ArtifactFileGateFacts) => {
    const status = capabilityStatus("files", {
      declared,
      approved,
      dataClass: item.dataClass,
      mode: renderModeOf(item),
      served: ctx.served,
    });
    if (status !== "effective") throw new BridgeError(status, "files");
  };
}

/**
 * `POST /api/items/:id/versions/:versionId/bridge/files` (`files.add`).
 *
 * Enforces admission BEFORE buffering the request body: process + file concurrency slots,
 * X-Hub-Render, render call rate, item + item-file slots, Content-Type === application/octet-stream,
 * strictly URI-decoded X-Hub-File-Name, optional X-Hub-File-Media-Type, Content-Length cap,
 * render write rate, and read-only DB precheck (`checkAddArtifactFileAdmission` — access, html,
 * `files` capability effective, file count & total bytes limits). Only then reads the capped
 * body and commits via `addArtifactFile` (`withUploads`, never holding a DB tx across BlobStore.put).
 */
export async function bridgeAddFile(
  ctx: OpsContext,
  principal: UserPrincipal,
  input: { itemId: string; versionId: string; request: Request },
): Promise<BridgeHttpResponse> {
  const { bridge } = ctx;
  const releaseProcess = bridge.admission.enterProcess();
  let releaseFileProcess: Release;
  try {
    releaseFileProcess = bridge.fileAdmission.enterProcess();
  } catch (err) {
    releaseProcess();
    throw err;
  }
  const deadline = new Date(Date.now() + bridge.deadlineMs);
  const timer = new AbortController();
  const timeout = setTimeout(() => timer.abort(), bridge.deadlineMs);
  const signal = AbortSignal.any([input.request.signal, timer.signal]);
  const releases: Release[] = [releaseProcess, releaseFileProcess];
  const work = bridgeAddFileSteps(ctx, principal, input, {
    deadline,
    signal,
    hold: (r) => releases.push(r),
  });
  void work
    .finally(() => {
      clearTimeout(timeout);
      for (const release of releases) release();
    })
    .catch(() => {});
  const aborted = new Promise<"aborted">((resolve) => {
    if (signal.aborted) resolve("aborted");
    else signal.addEventListener("abort", () => resolve("aborted"), { once: true });
  });
  const outcome = await Promise.race([
    work.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    ),
    aborted,
  ]);
  if (outcome === "aborted") throw deadlineExceeded();
  if ("value" in outcome) return outcome.value;
  const err = outcome.error;
  if (err instanceof BridgeDeadlineError || err instanceof BodyReadAborted || signal.aborted) {
    throw deadlineExceeded();
  }
  const answer = toBridgeResponse(err);
  if (answer) return answer;
  if (err instanceof HttpError || err instanceof CoreError) throw err;
  if (!(err instanceof MethodDefect)) {
    console.error(`hub: bridge: files.add failed (${err instanceof Error ? err.name : typeof err})`);
  }
  throw new HttpError(500, "internal", "internal error");
}

async function bridgeAddFileSteps(
  ctx: OpsContext,
  principal: UserPrincipal,
  input: { itemId: string; versionId: string; request: Request },
  call: { deadline: Date; signal: AbortSignal; hold(release: Release): void },
): Promise<BridgeHttpResponse> {
  const { bridge, deps } = ctx;
  const { itemId, versionId, request } = input;
  const { signal, deadline } = call;
  const stopIfAborted = () => {
    if (signal.aborted) throw new BridgeDeadlineError();
  };

  const { actor, renderId, render } = await verifyBridgeRender(
    ctx,
    principal,
    itemId,
    versionId,
    request,
    signal,
  );
  const wait = bridge.rate.take(renderId);
  if (wait > 0) throw new BridgeError("rate_limited", wait * 1000);

  call.hold(bridge.admission.enterItem(itemId));
  call.hold(bridge.fileAdmission.enterItem(itemId));

  // Header & Content-Length checks BEFORE buffering body.
  if (mediaTypeOf(request) !== "application/octet-stream") throw new BridgeError("invalid_params");
  const rawName = request.headers.get(BRIDGE_FILE_NAME_HEADER);
  if (rawName === null || rawName.length === 0) throw new BridgeError("invalid_params");
  let decodedName: string;
  try {
    decodedName = decodeURIComponent(rawName);
  } catch {
    throw new BridgeError("invalid_params");
  }
  const name = validateArtifactFileName(decodedName);

  const rawMediaType = request.headers.get(BRIDGE_FILE_MEDIA_TYPE_HEADER);
  const mediaType = rawMediaType === null ? undefined : validateArtifactFileMediaType(rawMediaType);

  let declaredSize: number | undefined;
  const rawLength = request.headers.get("content-length");
  if (rawLength !== null) {
    if (!/^\d+$/.test(rawLength.trim())) throw new BridgeError("invalid_params");
    const parsedLen = Number(rawLength.trim());
    if (!Number.isSafeInteger(parsedLen) || parsedLen > bridge.fileLimits.maxFileBytes) {
      throw new BridgeError("too_large");
    }
    declaredSize = parsedLen;
  }

  const writeWait = bridge.writeRate.take(renderId);
  if (writeWait > 0) throw new BridgeError("rate_limited", writeWait * 1000);

  const gate = makeFilesGate(ctx, render.declared);
  const denied = (code: string, reason: string) =>
    recordBridgeDenial(ctx, actor, {
      itemId,
      versionId,
      method: "files.add",
      renderId,
      code,
      reason,
      deadline,
      signal,
    });

  // Pre-buffering DB admission check (access, html, capability, count & total-bytes limits).
  try {
    await checkAddArtifactFileAdmission(deps, principal, itemId, versionId, {
      gate,
      ...(declaredSize !== undefined ? { declaredSize } : {}),
      limits: bridge.fileLimits,
      signal,
      deadline,
    });
  } catch (err) {
    if (err instanceof BridgeAccessDenied) await denied("not_found", err.reason);
    else if (err instanceof BridgeError && CAPABILITY_CODES.includes(err.code)) {
      await denied(err.code, err.code);
    }
    throw defectOf(err, "files.add", signal);
  }

  // Only buffer the body once admission passed.
  const bytes = await readBodyLimited(request, bridge.fileLimits.maxFileBytes, signal);
  stopIfAborted();

  try {
    const file = await addArtifactFile(deps, principal, {
      itemId,
      versionId,
      name,
      ...(mediaType !== undefined ? { mediaType } : {}),
      bytes,
      gate,
      limits: bridge.fileLimits,
      method: "files.add",
      renderId,
      signal,
      deadline,
    });
    const result = {
      id: file.id,
      name: file.name,
      media_type: file.mediaType,
      size: file.size,
      created_at: file.createdAt.toISOString(),
    };
    return bridgeSuccess(encodeBridgeAnswer({ ok: true, result }));
  } catch (err) {
    if (err instanceof BridgeAccessDenied) await denied("not_found", err.reason);
    else if (err instanceof BridgeError && CAPABILITY_CODES.includes(err.code)) {
      await denied(err.code, err.code);
    }
    throw defectOf(err, "files.add", signal);
  }
}

/**
 * `GET /api/items/:id/versions/:versionId/bridge/files/:fileId` (`files.get`).
 *
 * Holds process + item + file concurrency slots and the deadline timer across the DB/BlobStore
 * fetch AND throughout the streaming `ReadableStream` response until the last byte is pulled,
 * the reader cancels, or the deadline aborts.
 */
export async function bridgeGetFile(
  ctx: OpsContext,
  principal: UserPrincipal,
  input: { itemId: string; versionId: string; fileId: string; request: Request },
): Promise<Response> {
  const { bridge } = ctx;
  const releaseProcess = bridge.admission.enterProcess();
  let releaseFileProcess: Release;
  try {
    releaseFileProcess = bridge.fileAdmission.enterProcess();
  } catch (err) {
    releaseProcess();
    throw err;
  }
  const deadline = new Date(Date.now() + bridge.deadlineMs);
  const timer = new AbortController();
  const timeout = setTimeout(() => timer.abort(), bridge.deadlineMs);
  const signal = AbortSignal.any([input.request.signal, timer.signal]);
  const releases: Release[] = [releaseProcess, releaseFileProcess];
  let released = false;
  const releaseAll = () => {
    if (released) return;
    released = true;
    clearTimeout(timeout);
    for (const release of releases) release();
  };

  let callerAborted = false;
  let workSettled = false;
  const work = bridgeGetFileSteps(ctx, principal, input, {
    deadline,
    signal,
    hold: (r) => releases.push(r),
  });
  void work
    .finally(() => {
      workSettled = true;
      if (callerAborted) releaseAll();
    })
    .catch(() => {});

  const aborted = new Promise<"aborted">((resolve) => {
    if (signal.aborted) resolve("aborted");
    else signal.addEventListener("abort", () => resolve("aborted"), { once: true });
  });
  const outcome = await Promise.race([
    work.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    ),
    aborted,
  ]);
  if (outcome === "aborted") {
    callerAborted = true;
    if (workSettled) releaseAll();
    throw deadlineExceeded();
  }
  if ("error" in outcome) {
    releaseAll();
    const err = outcome.error;
    if (err instanceof BridgeDeadlineError || signal.aborted) throw deadlineExceeded();
    const answer = toBridgeResponse(err);
    if (answer) return new Response(answer.body, { status: answer.status, headers: answer.headers });
    if (err instanceof HttpError || err instanceof CoreError) throw err;
    if (!(err instanceof MethodDefect)) {
      console.error(`hub: bridge: files.get failed (${err instanceof Error ? err.name : typeof err})`);
    }
    throw new HttpError(500, "internal", "internal error");
  }

  const file = outcome.value;
  if (signal.aborted) {
    releaseAll();
    throw deadlineExceeded();
  }

  // Hand ownership of slots, deadline timer, and byte buffer to the streaming response.
  // highWaterMark: 0 ensures the slot stays held until the consumer pulls the final chunk,
  // cancels the stream, or the deadline aborts.
  let offset = 0;
  let bytes: Uint8Array | null = file.bytes;
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    bytes = null;
    signal.removeEventListener("abort", onAbort);
    releaseAll();
  };
  const onAbort = () => {
    const ctrl = streamController;
    finish();
    if (ctrl) {
      try {
        ctrl.error(deadlineExceeded());
      } catch {}
    }
  };
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        streamController = controller;
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        if (!bytes || bytes.byteLength === 0) {
          controller.close();
          finish();
        }
      },
      pull(controller) {
        if (finished || !bytes) return;
        if (signal.aborted) {
          onAbort();
          return;
        }
        const end = Math.min(offset + BRIDGE_FILE_STREAM_CHUNK_BYTES, bytes.byteLength);
        const chunk = bytes.subarray(offset, end);
        offset = end;
        controller.enqueue(chunk);
        if (offset >= bytes.byteLength) {
          controller.close();
          finish();
        }
      },
      cancel() {
        finish();
      },
    },
    { highWaterMark: 0 },
  );

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(file.size),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "Cross-Origin-Resource-Policy": "same-origin",
      [BRIDGE_FILE_ID_HEADER]: file.id,
      [BRIDGE_FILE_NAME_HEADER]: encodeURIComponent(file.name),
      [BRIDGE_FILE_MEDIA_TYPE_HEADER]: file.mediaType,
      [BRIDGE_FILE_SIZE_HEADER]: String(file.size),
    },
  });
}

async function bridgeGetFileSteps(
  ctx: OpsContext,
  principal: UserPrincipal,
  input: { itemId: string; versionId: string; fileId: string; request: Request },
  call: { deadline: Date; signal: AbortSignal; hold(release: Release): void },
): Promise<ArtifactFileBytes> {
  const { bridge, deps } = ctx;
  const { itemId, versionId, fileId, request } = input;
  const { signal, deadline } = call;

  const { actor, renderId, render } = await verifyBridgeRender(
    ctx,
    principal,
    itemId,
    versionId,
    request,
    signal,
  );
  const wait = bridge.rate.take(renderId);
  if (wait > 0) throw new BridgeError("rate_limited", wait * 1000);

  call.hold(bridge.admission.enterItem(itemId));
  call.hold(bridge.fileAdmission.enterItem(itemId));

  if (!normalizeId(fileId, "artifactFile")) throw new BridgeError("invalid_params");

  const gate = makeFilesGate(ctx, render.declared);
  const denied = (code: string, reason: string) =>
    recordBridgeDenial(ctx, actor, {
      itemId,
      versionId,
      method: "files.get",
      renderId,
      code,
      reason,
      deadline,
      signal,
    });

  try {
    return await getArtifactFile(deps, principal, itemId, fileId, {
      mode: "bridge",
      versionId,
      gate,
      method: "files.get",
      renderId,
      signal,
      deadline,
    });
  } catch (err) {
    if (err instanceof BridgeAccessDenied) await denied("not_found", err.reason);
    else if (err instanceof BridgeError && CAPABILITY_CODES.includes(err.code)) {
      await denied(err.code, err.code);
    }
    throw defectOf(err, "files.get", signal);
  }
}

// ---- Hub Files tab (independent of current `files` capability approval) ----

/** JSON metadata for one stored artifact file. Never carries uploader identity or blob digest. */
export function artifactFileJson(f: ArtifactFileView) {
  return {
    id: f.id,
    name: f.name,
    media_type: f.mediaType,
    size: f.size,
    created_at: iso(f.createdAt),
  };
}

/**
 * Lists files saved on an item in commit order (editor+). Works even after the `files`
 * capability has been revoked or limits were lowered. Never returns uploader identity.
 */
export async function listFiles(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  input: PageInput = {},
) {
  if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100)) {
    throw invalid("limit must be an integer from 1 to 100");
  }
  const page = await listArtifactFiles(ctx.deps, principal, itemId, {
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(input.cursor ? { cursor: input.cursor } : {}),
  });
  return {
    files: page.files.map(artifactFileJson),
    next_cursor: page.nextCursor,
  };
}

/**
 * Reads one stored file's metadata and bytes for download from the Hub Files tab (editor+).
 * Independent of whether `files` is currently declared or approved; concurrent deletion returns
 * 404 without writing an allowed `artifact_file.read` audit row.
 */
export async function readFile(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  fileId: string,
  signal?: AbortSignal,
): Promise<ArtifactFileBytes> {
  try {
    return await getArtifactFile(ctx.deps, principal, itemId, fileId, {
      mode: "hub",
      source: "files_tab",
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    if (err instanceof BridgeDeadlineError) throw deadlineExceeded();
    throw err;
  }
}

/**
 * Deletes one stored file from the Hub Files tab (people in person, editor+). Core refuses
 * agent tokens before reading the item, locks the item row first and verifies rank after lock,
 * removes unreferenced blobs after commit, and audits as `artifact_file.delete`.
 */
export async function removeFile(ctx: OpsContext, principal: Principal, itemId: string, fileId: string) {
  await deleteArtifactFile(ctx.deps, principal, itemId, fileId);
  return { deleted: true as const };
}

/**
 * The owner's per-item interactive opt-in. Core refuses every agent (whatever its scopes)
 * and every person but the owner, and audits each refusal as `item.render_mode`.
 */
export async function setRenderMode(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  input: unknown,
  actorVerification?: ShareActorVerification,
) {
  const body = z.object({ interactive: z.boolean() }).strict().parse(input);
  const change = await setHtmlInteractive(ctx.deps, principal, itemId, body.interactive, actorVerification);
  const item = await getItem(ctx.deps, principal, itemId);
  return {
    item_id: change.itemId,
    before: { interactive_opt_in: change.before },
    after: { interactive_opt_in: change.after },
    render: renderJson(item),
  };
}

// ---- Sharing ----

/** Several sharing changes in one transaction; returns what changed and the resulting state. */
export async function share(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  input: unknown,
  actorVerification?: ShareActorVerification,
) {
  const change = shareChangeSchema.parse(input);
  const people = normalizeSharePeopleInput(ctx.config, change.people);
  const removeUserIds = change.remove_user_ids?.map((raw) => {
    const uid = normalizeId(raw, "user");
    if (!uid) throw invalid("invalid user_id");
    return uid;
  });
  const effectiveVerification: ShareActorVerification = actorVerification ?? {
    expectedOidcIssuer: activeOidcIssuer(ctx.config),
    isActorAllowed: (email) => emailDomainAllowed(email, ctx.config.allowedEmailDomains),
    ...(principal.kind === "agent" && principal.tokenId
      ? { requireAgentTokensEnabled: { defaults: ctx.config.features } }
      : {}),
  };
  const changes = await updateSharing(ctx.deps, principal, itemId, {
    ...(people ? { people } : {}),
    ...(change.remove_people ? { removePeople: change.remove_people } : {}),
    ...(removeUserIds ? { removeUserIds } : {}),
    ...(change.organisation ? { organisation: change.organisation } : {}),
    assertShareableEmail: (email: string) => assertShareableEmail(ctx.config, email),
    actorVerification: effectiveVerification,
  });
  const state = await listGrants(ctx.deps, principal, itemId);
  return { changes: sharingChangesJson(changes), sharing: sharingJson(state) };
}

// ---- Comments ----

export function commentJson(c: CommentView) {
  return {
    id: c.id,
    number: c.number,
    thread_id: c.threadId,
    body: c.body,
    deleted: c.deleted,
    author: c.author ? { email: c.author.email, name: c.author.name } : null,
    agent: c.agent ? { id: c.agent.id, name: c.agent.name } : null,
    created_at: iso(c.createdAt),
    deleted_at: iso(c.deletedAt),
    edited_at: iso(c.editedAt),
    mine: c.mine,
    can_delete: c.canDelete,
    can_edit: c.canEdit,
    starts_thread: c.startsThread,
  };
}

export function threadJson(t: ThreadView) {
  return {
    id: t.id,
    item_id: t.itemId,
    can_delete: t.canDelete,
    revision: t.revision,
    version_id: t.versionId,
    version_number: t.versionNumber,
    outdated: t.outdated,
    quote: t.quote,
    ...(t.anchor ? { anchor: t.anchor } : {}),
    created_at: iso(t.createdAt),
    resolved: t.resolved
      ? {
          at: iso(t.resolved.at),
          by: t.resolved.by ? { email: t.resolved.by.email, name: t.resolved.by.name } : null,
          agent: t.resolved.agent ? { id: t.resolved.agent.id, name: t.resolved.agent.name } : null,
        }
      : null,
    // An explicit reopen nobody has answered yet (no reply since, not resolved again); else null.
    reopened: t.reopened
      ? {
          number: t.reopened.number,
          at: iso(t.reopened.at),
          by: t.reopened.by ? { email: t.reopened.by.email, name: t.reopened.by.name } : null,
          agent: t.reopened.agent ? { id: t.reopened.agent.id, name: t.reopened.agent.name } : null,
        }
      : null,
    comments: t.comments.map(commentJson),
    // How many of the thread's oldest comments this answer left out: a `wait` answer over its
    // budget keeps the newest; a list page that goes on inside a thread an earlier page cut
    // leaves out what that page carried. Elsewhere 0 (every write returns the thread whole).
    omitted_comments: t.omittedComments,
    // How many of its newest comments a list page left out: the page's `next_cursor` goes on
    // inside the thread. Elsewhere 0. Additive (release after v7): absent from older hubs.
    more_comments: t.moreComments,
  };
}

export const threadStatusSchema = z.enum(THREAD_STATUSES);
/** A comment body: 1 to 10000 characters after trimming (checked in core). */
export const commentBodySchema = z.string();
/** The quoted passage a thread is about: 1 to 1000 characters after trimming (checked in core). */
export const commentQuoteSchema = z.string();

export const startThreadSchema = z
  .object({
    body: commentBodySchema,
    quote: commentQuoteSchema.optional(),
    version_id: z.string().min(1).optional(),
    // A CommentAnchor, or the element point a web app from before `anchor` sends (core converts it).
    anchor: z
      .custom<CommentAnchor>((value) => parseCommentAnchor(value) !== null, "invalid comment anchor")
      .optional(),
  })
  .strict();
const commentTextSchema = z.object({ body: commentBodySchema }).strict();
/** A comment number: the newest comment in the thread the caller has read (checked in core too). */
export const lastSeenCommentSchema = z
  .number()
  .int({ error: "last_seen_comment must be a comment number (an integer from 1)" })
  .min(1, { error: "last_seen_comment must be a comment number (an integer from 1)" });
export const resolvedSchema = z
  .object({ resolved: z.boolean(), last_seen_comment: lastSeenCommentSchema.optional() })
  .strict();

export interface CommentListInput extends PageInput {
  status?: string | undefined;
  /** That thread only. */
  thread_id?: string | undefined;
}

/**
 * The item's threads with their comments, oldest first, paged by thread and by size (at most
 * LIST_MAX_COMMENTS comments and LIST_MAX_TEXT_CHARS characters a page; a thread too large for a
 * page is cut to its oldest comments, says `more_comments`, and `next_cursor` goes on inside it).
 * `thread_id` lists that thread only. `can_comment` is the
 * caller's ability to start threads and reply, from its rank (never a constant); `wait_cursor` is
 * a `wait` cursor for the item as of this read (pass it to `wait` as `since`), not the paging
 * cursor (`next_cursor`, passed back as the `cursor` argument). Audited as `comment.list`.
 */
export async function listComments(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  input: CommentListInput = {},
) {
  const status = input.status === undefined ? undefined : threadStatusSchema.parse(input.status);
  if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100)) {
    throw invalid("limit must be an integer from 1 to 100");
  }
  const page = await listThreads(ctx.deps, principal, itemId, {
    ...(status ? { status } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(input.cursor ? { cursor: input.cursor } : {}),
    ...(input.thread_id ? { threadId: input.thread_id } : {}),
  });
  return {
    threads: page.entries.map(threadJson),
    next_cursor: page.nextCursor,
    role: page.role,
    can_comment: page.canComment,
    wait_cursor: page.waitCursor,
    activity: activityJson(page.activity),
  };
}

export function activityJson(a: CommentActivity) {
  return {
    threads: a.threads,
    open_threads: a.openThreads,
    latest_number: a.latestNumber,
    deleted_comments: a.deletedComments,
    revision: a.revision,
    // The caller's own role (from the same access check), nothing about anyone else.
    role: a.role,
  };
}

/**
 * The item's comment activity marker: numbers (thread counts, the highest number, deleted
 * comments) and the caller's own role, no text. For the web app to poll while the Comments tab is visible and list
 * (audited) only when the marker differs from the one its last list returned (`activity`).
 * Requires viewer, like the list; not audited when allowed, denials are.
 */
export async function getCommentActivity(ctx: OpsContext, principal: Principal, itemId: string) {
  return activityJson(await commentActivity(ctx.deps, principal, itemId));
}

export async function getCommentAnchors(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  versionId: string,
) {
  const result = await listCommentAnchors(ctx.deps, principal, itemId, versionId);
  // Keep older clients from treating candidates as current pins (including point fallbacks).
  const anchors = [];
  const earlier = [];
  for (const { threadId, anchor, author, agent, earlierVersion } of result.anchors) {
    const pin = { thread_id: threadId, anchor, author, agent };
    if (earlierVersion === null) anchors.push(pin);
    else if (anchor.text) earlier.push({ ...pin, version_number: earlierVersion });
  }
  return {
    can_comment: result.canComment,
    anchors,
    ...(earlier.length ? { earlier } : {}),
  };
}

/** Starts a thread, optionally at a point in an HTML version. Returns the whole thread and the new comment. */
export async function startCommentThread(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  input: unknown,
) {
  const body = startThreadSchema.parse(input);
  const r = await startThread(ctx.deps, principal, itemId, {
    body: body.body,
    ...(body.quote !== undefined ? { quote: body.quote } : {}),
    ...(body.version_id !== undefined ? { versionId: canonicalId(body.version_id) } : {}),
    ...(body.anchor !== undefined ? { anchor: body.anchor } : {}),
  });
  ctx.slack?.kick();
  return { thread: threadJson(r.thread), comment: commentJson(r.comment) };
}

/** Replies to a thread: `{ body }`. Returns the whole thread and the new comment. */
export async function replyToComment(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  threadId: string,
  input: unknown,
) {
  const body = commentTextSchema.parse(input);
  const r = await replyToThread(ctx.deps, principal, itemId, threadId, { body: body.body });
  ctx.slack?.kick();
  return { thread: threadJson(r.thread), comment: commentJson(r.comment) };
}

/**
 * Resolves (`{resolved: true}`) or reopens a thread. Returns the whole thread. With
 * `last_seen_comment` (resolve only), an open thread that gained a comment the caller did not
 * write since that number is not resolved: 409 `thread_changed`.
 */
export async function setCommentResolved(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  threadId: string,
  input: unknown,
) {
  const body = resolvedSchema.parse(input);
  if (body.last_seen_comment !== undefined && !body.resolved) {
    throw invalid("last_seen_comment applies only to a resolve (resolved: true)");
  }
  const thread = await setThreadResolved(ctx.deps, principal, itemId, threadId, body.resolved, {
    ...(body.last_seen_comment !== undefined ? { lastSeenComment: body.last_seen_comment } : {}),
  });
  return { thread: threadJson(thread) };
}

export async function changeComment(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  threadId: string,
  commentId: string,
  input: unknown,
) {
  const { body } = commentTextSchema.parse(input);
  const thread = await editComment(ctx.deps, principal, itemId, threadId, commentId, body);
  return { thread: threadJson(thread) };
}

/** Deletes one comment and returns the remaining thread, or null if it is empty. */
export async function removeComment(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  threadId: string,
  commentId: string,
) {
  const { thread, revision } = await deleteComment(ctx.deps, principal, itemId, threadId, commentId);
  ctx.slack?.kick();
  return { thread: thread ? threadJson(thread) : null, revision };
}

export async function removeThread(ctx: OpsContext, principal: Principal, itemId: string, threadId: string) {
  const revision = await deleteThread(ctx.deps, principal, itemId, threadId);
  ctx.slack?.kick();
  return { thread: null, revision };
}

export interface WaitInput {
  since?: string | undefined;
  timeoutSeconds?: number | undefined;
}

/**
 * Blocks until the item has feedback for the caller (core `waitForFeedback`), within this
 * process's concurrent-wait bounds: 429 `too_many_waits_for_caller` beyond the caller's own,
 * 503 `too_many_waits` beyond the process's. `signal` is the request's: a client that goes
 * away ends the wait. Shutdown ends it too (answered as a timeout). An answer carries at most
 * WAIT_MAX_COMMENTS comments and WAIT_MAX_TEXT_CHARS characters of comment text: a cut thread
 * says `omitted_comments`, the answer says `omitted_threads` (threads left for the next wait).
 * Pass `wait_cursor` as `since` next time.
 */
export async function waitForComments(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  input: WaitInput = {},
  signal?: AbortSignal,
) {
  const { waits } = ctx;
  const r = await waits.run(waitCallerKey(principal), signal, (waitSignal) =>
    waitForFeedback(ctx.deps, principal, itemId, {
      ...(input.since !== undefined ? { since: input.since } : {}),
      ...(input.timeoutSeconds !== undefined ? { timeoutSeconds: input.timeoutSeconds } : {}),
      signal: waitSignal,
      pollIntervalMs: waits.pollIntervalMs,
      ...(waits.clock ? { clock: waits.clock } : {}),
    }),
  );
  return {
    feedback: r.feedback.map(threadJson),
    omitted_threads: r.omittedThreads,
    timed_out: r.timedOut,
    wait_cursor: r.waitCursor,
  };
}

// ---- Artifact state & files loop for agents, HTTP API, and CLI ----

const setStateBodySchema = z
  .object({
    value: z.unknown(),
    if_version: z.number().int().min(0).optional(),
  })
  .strict();

function stateLimitsFromConfig(config: Config) {
  return {
    maxValueBytes: config.state.maxValueBytes,
    maxKeys: config.state.maxKeys,
    maxTotalBytes: config.state.maxTotalBytes,
  };
}

export async function listState(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  query: { prefix?: string | undefined; cursor?: string | undefined; limit?: number | undefined } = {},
) {
  const r = await listArtifactState(ctx.deps, principal, itemId, {
    ...(query.prefix !== undefined ? { prefix: query.prefix } : {}),
    ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
    ...(query.limit !== undefined ? { limit: query.limit } : {}),
  });
  return {
    item_id: itemId,
    entries: r.entries,
    next_cursor: r.nextCursor,
  };
}

export async function getState(ctx: OpsContext, principal: Principal, itemId: string, key: string) {
  const entry = await getArtifactState(ctx.deps, principal, itemId, key);
  return { item_id: itemId, ...entry };
}

export async function setState(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  key: string,
  rawBody: unknown,
) {
  const body = setStateBodySchema.parse(rawBody);
  if (!Object.hasOwn(rawBody as object, "value")) {
    throw invalid("value is required");
  }
  const entry = await setArtifactState(
    ctx.deps,
    principal,
    itemId,
    {
      key,
      value: body.value,
      ...(body.if_version !== undefined ? { ifVersion: body.if_version } : {}),
    },
    stateLimitsFromConfig(ctx.config),
  );
  return { item_id: itemId, ...entry };
}

export async function deleteState(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  key: string,
  ifVersion?: number,
) {
  const r = await deleteArtifactState(ctx.deps, principal, itemId, {
    key,
    ...(ifVersion !== undefined ? { ifVersion } : {}),
  });
  return { item_id: itemId, ...r };
}

const TEXT_LIKE_MEDIA_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/x-ndjson",
  "application/yaml",
  "image/svg+xml",
]);

function isTextMediaType(mediaType: string): boolean {
  const base = mediaType.split(";")[0]?.trim().toLowerCase() ?? "";
  return (
    base.startsWith("text/") ||
    TEXT_LIKE_MEDIA_TYPES.has(base) ||
    base.endsWith("+json") ||
    base.endsWith("+xml")
  );
}

/**
 * Reads one stored file inline for MCP agents (bounded by `mcpMaxInlineBytes`).
 * Includes `text_utf8` alongside `content_base64` when the file is UTF-8 text/JSON/CSV/etc.
 */
export async function readFileInline(
  ctx: OpsContext,
  principal: Principal,
  itemId: string,
  fileId: string,
  signal?: AbortSignal,
) {
  const file = await readFile(ctx, principal, itemId, fileId, signal);
  const limit = ctx.config.mcpMaxInlineBytes;
  if (file.bytes.byteLength > limit) {
    throw new TooLargeError(file.bytes.byteLength, limit);
  }
  let textUtf8: string | undefined;
  if (isTextMediaType(file.mediaType)) {
    try {
      textUtf8 = new TextDecoder("utf-8", { fatal: true }).decode(file.bytes);
    } catch {
      textUtf8 = undefined;
    }
  }
  return {
    item_id: itemId,
    file: {
      id: file.id,
      name: file.name,
      media_type: file.mediaType,
      size: file.size,
      created_at: iso(file.createdAt),
    },
    content_base64: Buffer.from(file.bytes).toString("base64"),
    ...(textUtf8 !== undefined ? { text_utf8: textUtf8 } : {}),
  };
}
