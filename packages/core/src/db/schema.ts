// Database schema for @artifact-hub/core.
//
// Rules this file follows (see packages/core/README.md):
// - every table carries org_id; entity IDs are app-generated ULIDs stored as UUIDs;
// - timestamps are timestamptz;
// - data that will need its own columns gets columns, not JSONB;
// - child rows reference their parent together with org_id, so a row can never point
//   across an organisation boundary.
//
// Database-level guarantees that cannot be expressed here (triggers) live in the
// hand-written triggers at the end of drizzle/0000_init.sql.

import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  json,
  jsonb,
  type PgTableExtraConfigValue,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { CommentAnchor, LegacyHtmlCommentAnchor } from "../comment-anchor.js";

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const createdAt = () => ts("created_at").notNull().defaultNow();

export const agentKind = pgEnum("agent_kind", ["delegated", "service"]);
export const itemKind = pgEnum("item_kind", ["html", "pdf", "docx", "xlsx"]);
export const dataClass = pgEnum("data_class", ["working", "confidential", "customer"]);
export const linkMode = pgEnum("link_mode", ["restricted", "organisation"]);
export const role = pgEnum("role", ["viewer", "commenter", "editor", "owner"]);
export const principalType = pgEnum("principal_type", ["user", "agent", "org"]);
export const renditionStatus = pgEnum("rendition_status", ["pending", "ready", "failed"]);
export const auditOutcome = pgEnum("audit_outcome", ["allowed", "denied"]);

export const orgs = pgTable(
  "orgs",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull(), // equals id; kept so every table carries org_id
    name: text("name").notNull(),
    createdAt: createdAt(),
  },
  (t) => [check("orgs_org_id_is_id", sql`${t.orgId} = ${t.id}`)],
);

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id),
    email: text("email").notNull(),
    displayName: text("display_name").notNull(),
    createdAt: createdAt(),
    // Added in 0003. Null until the person first signs in with a verified identity. A row
    // created by sharing with an email that has never signed in stays null until then, so
    // grants made to it resolve at first sign-in.
    signedInAt: ts("signed_in_at"),
    // Added in 0003. Set when the row was created by sharing (an invitation), not by sign-in.
    invitedByUserId: uuid("invited_by_user_id"),
    // Added in 0037. Organization-scoped OIDC (issuer, sub) binding so recycled emails cannot inherit grants.
    oidcIssuer: text("oidc_issuer"),
    oidcSub: text("oidc_sub"),
    // Added in 0042. Monotonically incremented whenever an OIDC denial or email collision revokes
    // existing sessions, preventing pre-denial browser cookies or OAuth codes from reactivating after recovery.
    sessionGeneration: integer("session_generation").notNull().default(0),
    // Added in 0046. High-water timestamp recorded whenever an OIDC denial or collision revokes
    // this subject's credentials; an older overlapping OIDC callback started at or before this
    // boundary cannot reactivate `signed_in_at` or mint a fresh session cookie.
    oidcDeniedAt: ts("oidc_denied_at"),
  },
  (t): PgTableExtraConfigValue[] => [
    unique("users_org_email_unique").on(t.orgId, t.email),
    unique("users_org_id_unique").on(t.orgId, t.id),
    uniqueIndex("users_org_oidc_subject_unique")
      .on(t.orgId, t.oidcIssuer, t.oidcSub)
      .where(sql`${t.oidcIssuer} IS NOT NULL AND ${t.oidcSub} IS NOT NULL`),
    check("users_email_lowercase", sql`${t.email} = lower(${t.email})`),
    check("users_oidc_subject_pair", sql`(${t.oidcIssuer} IS NULL) = (${t.oidcSub} IS NULL)`),
    foreignKey({
      name: "users_invited_by_fk",
      columns: [t.orgId, t.invitedByUserId],
      foreignColumns: [t.orgId, t.id],
    }),
  ],
);

// A submission is independent of the original item. Its candidate bytes stay
// private to the submitter and the local review queue, outside the item library.
export type TemplateFiles = Record<
  "listing.json" | "manifest.json" | "preview.png" | "template.html",
  string
>;
export type TemplateStatus = "pending" | "changes-requested" | "rejected" | "approved" | "published";

export const templateSubmissions = pgTable(
  "template_submissions",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull(),
    ownerId: uuid("owner_id").notNull(),
    previousId: uuid("previous_id"),
    slug: text("slug").notNull(),
    version: text("version").notNull(),
    digest: text("digest").notNull(),
    files: jsonb("files").$type<TemplateFiles>().notNull(),
    createdAt: createdAt(),
    status: text("status").$type<TemplateStatus>().notNull().default("pending"),
    reason: text("reason"),
    reviewerId: uuid("reviewer_id"),
    reviewerRef: text("reviewer_ref"),
    reviewChecks: text("review_checks").array(),
    reviewedAt: ts("reviewed_at"),
    publisherId: uuid("publisher_id"),
    publisherRef: text("publisher_ref"),
    publicationReason: text("publication_reason"),
    publishedAt: ts("published_at"),
  },
  (t): PgTableExtraConfigValue[] => [
    unique("template_submissions_owner_id_unique").on(t.orgId, t.ownerId, t.id),
    unique("template_submissions_digest_unique").on(t.orgId, t.ownerId, t.digest),
    unique("template_submissions_previous_unique").on(t.orgId, t.ownerId, t.previousId),
    uniqueIndex("template_submissions_pending_slug")
      .on(t.orgId, t.ownerId, t.slug)
      .where(sql`${t.status} = 'pending'`),
    foreignKey({
      name: "template_submissions_owner_fk",
      columns: [t.orgId, t.ownerId],
      foreignColumns: [users.orgId, users.id],
    }),
    foreignKey({
      name: "template_submissions_reviewer_fk",
      columns: [t.orgId, t.reviewerId],
      foreignColumns: [users.orgId, users.id],
    }),
    foreignKey({
      name: "template_submissions_publisher_fk",
      columns: [t.orgId, t.publisherId],
      foreignColumns: [users.orgId, users.id],
    }),
    foreignKey({
      name: "template_submissions_previous_fk",
      columns: [t.orgId, t.ownerId, t.previousId],
      foreignColumns: [t.orgId, t.ownerId, t.id],
    }),
    check(
      "template_submissions_state",
      sql`
      ${t.status} IN ('pending', 'changes-requested', 'rejected', 'approved', 'published')
      AND (${t.status} = 'published') = (${t.publishedAt} IS NOT NULL)
      AND (${t.status} = 'published') = (${t.publisherId} IS NOT NULL)
      AND (${t.status} = 'published') = (${t.publisherRef} IS NOT NULL)
      AND (${t.status} = 'published') = (${t.publicationReason} IS NOT NULL)
      AND (${t.status} = 'pending') = (${t.reviewerId} IS NULL)
      AND (${t.status} = 'pending') = (${t.reviewerRef} IS NULL)
      AND (${t.status} = 'pending') = (${t.reviewChecks} IS NULL)
      AND (${t.status} = 'pending') = (${t.reviewedAt} IS NULL)
      AND (${t.status} = 'pending') = (${t.reason} IS NULL)
      AND ${t.reviewerId} IS DISTINCT FROM ${t.ownerId}
      AND ${t.publisherId} IS DISTINCT FROM ${t.ownerId}
    `,
    ),
  ],
);

export const agents = pgTable(
  "agents",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull(),
    kind: agentKind("kind").notNull(),
    // Set for delegated agents (the user it acts for); null for service agents.
    userId: uuid("user_id"),
    name: text("name").notNull(),
    createdByUserId: uuid("created_by_user_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("agents_org_id_unique").on(t.orgId, t.id),
    foreignKey({ name: "agents_org_fk", columns: [t.orgId], foreignColumns: [orgs.id] }),
    foreignKey({
      name: "agents_user_fk",
      columns: [t.orgId, t.userId],
      foreignColumns: [users.orgId, users.id],
    }),
    foreignKey({
      name: "agents_created_by_fk",
      columns: [t.orgId, t.createdByUserId],
      foreignColumns: [users.orgId, users.id],
    }),
    check(
      "agents_kind_user",
      sql`(${t.kind} = 'delegated' AND ${t.userId} IS NOT NULL) OR (${t.kind} = 'service' AND ${t.userId} IS NULL)`,
    ),
  ],
);

export const agentTokens = pgTable(
  "agent_tokens",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    name: text("name").notNull(),
    // Hex SHA-256 of the raw token. The raw token is never stored.
    tokenHash: text("token_hash").notNull(),
    scopes: text("scopes").array().notNull(),
    resource: text("resource"),
    // Canonical OIDC issuer active when this token was minted (NULL when issued outside OIDC mode).
    issuedOidcIssuer: text("issued_oidc_issuer"),
    expiresAt: ts("expires_at"),
    revokedAt: ts("revoked_at"),
    lastUsedAt: ts("last_used_at"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("agent_tokens_hash_unique").on(t.tokenHash),
    unique("agent_tokens_org_id_unique").on(t.orgId, t.id),
    foreignKey({
      name: "agent_tokens_agent_fk",
      columns: [t.orgId, t.agentId],
      foreignColumns: [agents.orgId, agents.id],
    }),
    check("agent_tokens_hash_format", sql`${t.tokenHash} ~ '^[0-9a-f]{64}$'`),
    check(
      "agent_tokens_scopes_known",
      sql`${t.scopes} <@ ARRAY['read','comment','publish','share','audit']::text[]`,
    ),
    check("agent_tokens_resource_known", sql`${t.resource} IS NULL OR ${t.resource} IN ('mcp', 'cli')`),
  ],
);

export const oauthUsedCodes = pgTable(
  "oauth_used_codes",
  {
    codeHash: text("code_hash").primaryKey(),
    orgId: uuid("org_id").notNull(),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "oauth_used_codes_org_fk",
      columns: [t.orgId],
      foreignColumns: [orgs.id],
    }),
    check("oauth_used_codes_hash_format", sql`${t.codeHash} ~ '^[0-9a-f]{64}$'`),
    index("oauth_used_codes_expires_at_idx").on(t.expiresAt),
  ],
);

// Added in 0038: durable unredeemed OAuth 2.1 authorization grants consumed atomically via
// DELETE ... WHERE expires_at > clock_timestamp() RETURNING inside token issuance.
export const oauthAuthCodes = pgTable(
  "oauth_auth_codes",
  {
    codeHash: text("code_hash").primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check("oauth_auth_codes_hash_format", sql`${t.codeHash} ~ '^[0-9a-f]{64}$'`),
    index("oauth_auth_codes_expires_at_idx").on(t.expiresAt),
  ],
);

export const publishUploadTickets = pgTable(
  "publish_upload_tickets",
  {
    tokenHash: text("token_hash").primaryKey(),
    orgId: uuid("org_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    userId: uuid("user_id").notNull(),
    sourceTokenId: uuid("source_token_id"),
    // Added in 0046. Issuing authentication mode (`dev`, `cloudflare-access`, `oidc`) matched at
    // ticket read and phase-3 publish commit so tickets minted in one auth mode never survive cutover.
    issuedAuthMode: text("issued_auth_mode"),
    kind: itemKind("kind").notNull(),
    title: text("title").notNull(),
    message: text("message"),
    dataClass: dataClass("data_class").notNull(),
    capabilities: text("capabilities").array(),
    fileSize: bigint("file_size", { mode: "number" }).notNull(),
    fileSha256: text("file_sha256").notNull(),
    expiresAt: ts("expires_at").notNull(),
    itemId: uuid("item_id"),
    versionId: uuid("version_id"),
  },
  (t): PgTableExtraConfigValue[] => [
    foreignKey({
      name: "publish_upload_tickets_agent_fk",
      columns: [t.orgId, t.agentId],
      foreignColumns: [agents.orgId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "publish_upload_tickets_user_fk",
      columns: [t.orgId, t.userId],
      foreignColumns: [users.orgId, users.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "publish_upload_tickets_source_fk",
      columns: [t.orgId, t.sourceTokenId],
      foreignColumns: [agentTokens.orgId, agentTokens.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "publish_upload_tickets_item_fk",
      columns: [t.orgId, t.itemId],
      foreignColumns: [items.orgId, items.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "publish_upload_tickets_version_fk",
      columns: [t.orgId, t.versionId],
      foreignColumns: [versions.orgId, versions.id],
    }).onDelete("cascade"),
    index("publish_upload_tickets_expiry_idx").on(t.expiresAt),
    check("publish_upload_tickets_size_positive", sql`${t.fileSize} > 0`),
    check("publish_upload_tickets_complete_receipt", sql`(${t.itemId} IS NULL) = (${t.versionId} IS NULL)`),
    check(
      "publish_upload_tickets_auth_mode_valid",
      sql`${t.issuedAuthMode} IS NULL OR ${t.issuedAuthMode} IN ('dev', 'cloudflare-access', 'oidc')`,
    ),
  ],
);

export const updateUploadTickets = pgTable(
  "update_upload_tickets",
  {
    tokenHash: text("token_hash").primaryKey(),
    orgId: uuid("org_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    userId: uuid("user_id").notNull(),
    sourceTokenId: uuid("source_token_id"),
    issuedAuthMode: text("issued_auth_mode"),
    itemId: uuid("item_id").notNull(),
    kind: itemKind("kind").notNull(),
    message: text("message"),
    baseVersionId: uuid("base_version_id"),
    capabilities: text("capabilities").array(),
    fileSize: bigint("file_size", { mode: "number" }).notNull(),
    fileSha256: text("file_sha256").notNull(),
    expiresAt: ts("expires_at").notNull(),
    versionId: uuid("version_id"),
  },
  (t): PgTableExtraConfigValue[] => [
    foreignKey({
      name: "update_upload_tickets_agent_fk",
      columns: [t.orgId, t.agentId],
      foreignColumns: [agents.orgId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "update_upload_tickets_user_fk",
      columns: [t.orgId, t.userId],
      foreignColumns: [users.orgId, users.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "update_upload_tickets_source_fk",
      columns: [t.orgId, t.sourceTokenId],
      foreignColumns: [agentTokens.orgId, agentTokens.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "update_upload_tickets_item_fk",
      columns: [t.orgId, t.itemId],
      foreignColumns: [items.orgId, items.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "update_upload_tickets_version_fk",
      columns: [t.orgId, t.versionId],
      foreignColumns: [versions.orgId, versions.id],
    }).onDelete("cascade"),
    index("update_upload_tickets_expiry_idx").on(t.expiresAt),
    check("update_upload_tickets_size_positive", sql`${t.fileSize} > 0`),
  ],
);

export const items = pgTable(
  "items",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull(),
    kind: itemKind("kind").notNull(),
    title: text("title").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    dataClass: dataClass("data_class").notNull().default("working"),
    linkMode: linkMode("link_mode").notNull().default("restricted"),
    // Role granted by the organisation link; null while link_mode is restricted.
    linkRole: role("link_role"),
    currentVersionId: uuid("current_version_id"),
    createdAt: createdAt(),
    deletedAt: ts("deleted_at"),
    // Added in 0004: the owner turned interactive rendering on for this HTML
    // item. Honoured only for `confidential`; `working` is always interactive, `customer`
    // always static. Only the owner in person may change it (setHtmlInteractive).
    htmlInteractive: boolean("html_interactive").notNull().default(false),
    // Preserve feedback cursors when deleting rows that held the highest number.
    commentNumberFloor: integer("comment_number_floor").notNull().default(0),
    // Edits and deletions can change the list without allocating a feedback number.
    commentRevision: integer("comment_revision").notNull().default(0),
    // Added in 0036: monotonic per-item approval write counter so summary/detail reads and
    // mutations reconcile cleanly in O(1) without scanning `audit_events`.
    approvalRevision: integer("approval_revision").notNull().default(0),
  },
  (t): PgTableExtraConfigValue[] => [
    unique("items_org_id_unique").on(t.orgId, t.id),
    foreignKey({ name: "items_org_fk", columns: [t.orgId], foreignColumns: [orgs.id] }),
    foreignKey({
      name: "items_owner_fk",
      columns: [t.orgId, t.ownerUserId],
      foreignColumns: [users.orgId, users.id],
    }),
    // The current version must belong to this item.
    foreignKey({
      name: "items_current_version_fk",
      columns: [t.id, t.currentVersionId],
      foreignColumns: [versions.itemId, versions.id],
    }),
    check(
      "items_link_role",
      sql`(${t.linkMode} = 'restricted' AND ${t.linkRole} IS NULL) OR (${t.linkMode} = 'organisation' AND ${t.linkRole} IS NOT NULL AND ${t.linkRole} <> 'owner')`,
    ),
    index("items_org_owner_idx").on(t.orgId, t.ownerUserId),
    // Added in 0003: keyset pagination of item lists, newest first.
    index("items_org_created_idx").on(t.orgId, t.createdAt, t.id),
  ],
);

export const blobs = pgTable(
  "blobs",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id),
    sha256: text("sha256").notNull(),
    size: bigint("size", { mode: "number" }).notNull(),
    mediaType: text("media_type").notNull(),
    storageKey: text("storage_key").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "blobs_pk", columns: [t.orgId, t.sha256] }),
    check("blobs_sha256_format", sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
    check("blobs_size_nonneg", sql`${t.size} >= 0`),
    index("blobs_sha256_idx").on(t.sha256),
    // Added in 0002: purges re-check "does any row still use this key?" by storage key.
    index("blobs_storage_key_idx").on(t.storageKey),
  ],
);

// Bytes are never deleted inside a database transaction. deleteItem records here, in its
// own transaction, every blob row it removed; purgePendingBlobs deletes the bytes after
// commit, re-checking under the per-key advisory lock that no blob row uses the key.
// A pending row means bytes may be leaked (recoverable), never that live bytes are gone.
export const blobPurges = pgTable(
  "blob_purges",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id),
    sha256: text("sha256").notNull(),
    storageKey: text("storage_key").notNull(),
    requestedAt: ts("requested_at").notNull().defaultNow(),
    completedAt: ts("completed_at"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    // Added in 0006. A delete lease: set by purgePendingBlobs in a short transaction under the
    // key's advisory lock just before it asks the store to delete the bytes, and cleared when
    // it records the outcome. While a pending row's lease is unexpired, publishItem and
    // addVersion do not reserve the key (services/uploads.ts), so no upload can race the delete.
    deleteLeaseId: text("delete_lease_id"),
    deleteLeaseUntil: ts("delete_lease_until"),
  },
  (t) => [
    check("blob_purges_sha256_format", sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
    check("blob_purges_attempts_nonneg", sql`${t.attempts} >= 0`),
    index("blob_purges_pending_idx").on(t.requestedAt).where(sql`${t.completedAt} IS NULL`),
    index("blob_purges_storage_key_idx").on(t.storageKey),
  ],
);

// Added in 0005. Upload reservations: a row means "an upload to this storage key is in flight;
// its bytes must not be purged". publishItem/addVersion insert one per key in a short
// transaction under the key's advisory lock, upload with no transaction open, then delete it
// in the transaction that inserts the blob row. purgePendingBlobs leaves a key's bytes alone
// while a reservation for it exists, and expires reservations older than its staleness
// threshold (a process that died mid-upload), queueing a purge for bytes nothing references.
export const blobUploads = pgTable(
  "blob_uploads",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id),
    sha256: text("sha256").notNull(),
    storageKey: text("storage_key").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check("blob_uploads_sha256_format", sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
    index("blob_uploads_storage_key_idx").on(t.storageKey),
  ],
);

export const versions = pgTable(
  "versions",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull(),
    itemId: uuid("item_id").notNull(),
    number: integer("number").notNull(),
    parentVersionId: uuid("parent_version_id"),
    authorUserId: uuid("author_user_id").notNull(),
    actorAgentId: uuid("actor_agent_id"),
    message: text("message"),
    createdAt: createdAt(),
  },
  (t): PgTableExtraConfigValue[] => [
    unique("versions_item_number_unique").on(t.itemId, t.number),
    unique("versions_item_id_unique").on(t.itemId, t.id),
    unique("versions_org_id_unique").on(t.orgId, t.id),
    foreignKey({
      name: "versions_item_fk",
      columns: [t.orgId, t.itemId],
      foreignColumns: [items.orgId, items.id],
    }),
    // A parent must be a version of the same item.
    foreignKey({
      name: "versions_parent_same_item_fk",
      columns: [t.itemId, t.parentVersionId],
      foreignColumns: [t.itemId, t.id],
    }),
    foreignKey({
      name: "versions_author_fk",
      columns: [t.orgId, t.authorUserId],
      foreignColumns: [users.orgId, users.id],
    }),
    foreignKey({
      name: "versions_actor_agent_fk",
      columns: [t.orgId, t.actorAgentId],
      foreignColumns: [agents.orgId, agents.id],
    }),
    check("versions_number_positive", sql`${t.number} >= 1`),
  ],
);

export const versionBlobs = pgTable(
  "version_blobs",
  {
    orgId: uuid("org_id").notNull(),
    versionId: uuid("version_id").notNull(),
    // e.g. original | html | instant_json | docjson | capabilities
    role: text("role").notNull(),
    blobSha256: text("blob_sha256").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "version_blobs_pk", columns: [t.versionId, t.role] }),
    foreignKey({
      name: "version_blobs_version_fk",
      columns: [t.orgId, t.versionId],
      foreignColumns: [versions.orgId, versions.id],
    }),
    foreignKey({
      name: "version_blobs_blob_fk",
      columns: [t.orgId, t.blobSha256],
      foreignColumns: [blobs.orgId, blobs.sha256],
    }),
    check("version_blobs_role_format", sql`${t.role} ~ '^[a-z][a-z0-9_]{0,63}$'`),
    index("version_blobs_blob_idx").on(t.orgId, t.blobSha256),
  ],
);

export const renditions = pgTable(
  "renditions",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull(),
    versionId: uuid("version_id").notNull(),
    kind: text("kind").notNull(),
    producer: text("producer").notNull(),
    producerVersion: text("producer_version").notNull(),
    // Null until the rendition is ready.
    blobSha256: text("blob_sha256"),
    status: renditionStatus("status").notNull().default("pending"),
    createdAt: createdAt(),
    // Added in 0013 (services/renditions.ts). A build claims the row with a lease (lease_id,
    // lease_until) in one statement, runs the producer with no transaction or connection held,
    // and records the result only while the lease is still its own. A lease
    // left by a process that died expires and the next reader takes the row over. A failed
    // build clears the lease, counts the attempt, keeps the error and sets retry_after; until
    // then nobody calls the producer for the row again. media_type is the producer's, set with
    // the blob when the row becomes ready: the blob row is shared by every use of the same bytes
    // and keeps its first writer's media type.
    mediaType: text("media_type"),
    leaseId: text("lease_id"),
    leaseUntil: ts("lease_until"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    retryAfter: ts("retry_after"),
  },
  (t) => [
    unique("renditions_key_unique").on(t.versionId, t.kind, t.producer, t.producerVersion),
    check("renditions_attempts_nonneg", sql`${t.attempts} >= 0`),
    foreignKey({
      name: "renditions_version_fk",
      columns: [t.orgId, t.versionId],
      foreignColumns: [versions.orgId, versions.id],
    }),
    foreignKey({
      name: "renditions_blob_fk",
      columns: [t.orgId, t.blobSha256],
      foreignColumns: [blobs.orgId, blobs.sha256],
    }),
    check("renditions_ready_has_blob", sql`${t.status} <> 'ready' OR ${t.blobSha256} IS NOT NULL`),
    index("renditions_blob_idx").on(t.orgId, t.blobSha256),
  ],
);

export const grants = pgTable(
  "grants",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull(),
    itemId: uuid("item_id").notNull(),
    principalType: principalType("principal_type").notNull(),
    principalId: uuid("principal_id").notNull(),
    role: role("role").notNull(),
    grantedByUserId: uuid("granted_by_user_id").notNull(),
    grantedByAgentId: uuid("granted_by_agent_id"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("grants_item_principal_unique").on(t.itemId, t.principalType, t.principalId),
    foreignKey({
      name: "grants_item_fk",
      columns: [t.orgId, t.itemId],
      foreignColumns: [items.orgId, items.id],
    }),
    foreignKey({
      name: "grants_granted_by_fk",
      columns: [t.orgId, t.grantedByUserId],
      foreignColumns: [users.orgId, users.id],
    }),
    foreignKey({
      name: "grants_granted_by_agent_fk",
      columns: [t.orgId, t.grantedByAgentId],
      foreignColumns: [agents.orgId, agents.id],
    }),
    index("grants_principal_idx").on(t.orgId, t.principalType, t.principalId),
  ],
);

/**
 * The names a version may declare as bridge capabilities: `state`, `files`,
 * `viewer`, `ai` and `connector:<system>`. normalizeCapabilities (services/capabilities.ts) and
 * the check on capability_grants both use this pattern.
 */
export const CAPABILITY_NAME_PATTERN = "^(state|files|viewer|ai|connector:[a-z0-9][a-z0-9-]{0,63})$";

// The owner's approval of one capability for one item. A row means the
// owner approved it; it holds across versions until the owner revokes it (the row is deleted) or
// the item is deleted (deleteItem, and the sweep in services/purge.ts for rows left by a writer
// from before this table). A grant for a name a version does not declare does nothing.
export const capabilityGrants = pgTable(
  "capability_grants",
  {
    orgId: uuid("org_id").notNull(),
    itemId: uuid("item_id").notNull(),
    capability: text("capability").notNull(),
    approvedByUserId: uuid("approved_by_user_id").notNull(),
    approvedAt: ts("approved_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "capability_grants_pk", columns: [t.itemId, t.capability] }),
    foreignKey({
      name: "capability_grants_item_fk",
      columns: [t.orgId, t.itemId],
      foreignColumns: [items.orgId, items.id],
    }),
    foreignKey({
      name: "capability_grants_approved_by_fk",
      columns: [t.orgId, t.approvedByUserId],
      foreignColumns: [users.orgId, users.id],
    }),
    check(
      "capability_grants_capability_format",
      sql`${t.capability} ~ '${sql.raw(CAPABILITY_NAME_PATTERN)}'`,
    ),
  ],
);

/** A state key (`state`): the pattern state.ts's parse checks and the table's check repeats. */
export const STATE_KEY_PATTERN = "^[A-Za-z0-9._:-]{1,128}$";

// Added in 0020. A page's shared state (`state`): one row per item and
// key. It belongs to the item, not to a version, and no row names a person: who wrote is in the
// `artifact_state.write` audit row. `value` is the text JSON.stringify made of the value the
// page sent, stored as `json`, which keeps that text as it is (so a page reads back the value
// as it wrote it; `jsonb` would reorder an object's members). `version` is the item's state
// revision at the key's last write; `bytes` is the key's length plus the value's length in
// UTF-8 bytes. deleteItem deletes the item's rows, and the sweep in services/purge.ts those a
// writer from before the table left.
export const artifactState = pgTable(
  "artifact_state",
  {
    orgId: uuid("org_id").notNull(),
    itemId: uuid("item_id").notNull(),
    key: text("key").notNull(),
    value: json("value").notNull(),
    version: bigint("version", { mode: "number" }).notNull(),
    bytes: integer("bytes").notNull(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "artifact_state_pk", columns: [t.itemId, t.key] }),
    foreignKey({
      name: "artifact_state_item_fk",
      columns: [t.orgId, t.itemId],
      foreignColumns: [items.orgId, items.id],
    }),
    check("artifact_state_key_format", sql`${t.key} ~ '${sql.raw(STATE_KEY_PATTERN)}'`),
    check("artifact_state_version_positive", sql`${t.version} >= 1`),
    check("artifact_state_bytes_positive", sql`${t.bytes} >= 1`),
  ],
);

// Added in 0020. The item's state revision: one row per item that has had a state write,
// raised by one for every write that is applied, so a revision is never given out twice for an
// item, also across a delete of its key.
export const artifactStateRevisions = pgTable(
  "artifact_state_revisions",
  {
    orgId: uuid("org_id").notNull(),
    itemId: uuid("item_id").primaryKey(),
    revision: bigint("revision", { mode: "number" }).notNull(),
  },
  (t) => [
    foreignKey({
      name: "artifact_state_revisions_item_fk",
      columns: [t.orgId, t.itemId],
      foreignColumns: [items.orgId, items.id],
    }),
    check("artifact_state_revisions_positive", sql`${t.revision} >= 1`),
  ],
);

// Added in 0021. Files stored by an interactive HTML page (`files`): one row per
// stored file, backed by an org-scoped blob row. `seq` is allocated monotonically per item
// from `artifact_file_revisions` under the item row lock so `files.list` orders strictly by
// commit order with a keyset cursor and deleted sequence numbers are never reused. `media_type`
// lives directly on the file row so reads never trust the shared `blobs.media_type` column.
// `created_by_user_id` is kept strictly for owner audit/lifecycle and is never returned over the
// bridge or to non-owners. No ON DELETE CASCADE on `artifact_files_blob_fk` so any code
// that forgets this table fails closed instead of losing bytes.
export const artifactFiles = pgTable(
  "artifact_files",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull(),
    itemId: uuid("item_id").notNull(),
    seq: bigint("seq", { mode: "number" }).notNull(),
    name: text("name").notNull(),
    mediaType: text("media_type").notNull(),
    blobSha256: text("blob_sha256").notNull(),
    size: integer("size").notNull(),
    createdByUserId: uuid("created_by_user_id"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "artifact_files_item_fk",
      columns: [t.orgId, t.itemId],
      foreignColumns: [items.orgId, items.id],
    }),
    foreignKey({
      name: "artifact_files_blob_fk",
      columns: [t.orgId, t.blobSha256],
      foreignColumns: [blobs.orgId, blobs.sha256],
    }),
    foreignKey({
      name: "artifact_files_created_by_fk",
      columns: [t.orgId, t.createdByUserId],
      foreignColumns: [users.orgId, users.id],
    }),
    unique("artifact_files_item_seq_unique").on(t.itemId, t.seq),
    index("artifact_files_org_blob_idx").on(t.orgId, t.blobSha256),
    check("artifact_files_seq_positive", sql`${t.seq} >= 1`),
    check("artifact_files_size_nonneg", sql`${t.size} >= 0`),
    check("artifact_files_name_len", sql`char_length(${t.name}) BETWEEN 1 AND 255`),
  ],
);

// Added in 0021. The item's file commit sequence: one row per item that has stored a file,
// raised by one under the item row lock for every committed `files.add` so `seq` is strictly
// monotonic and never reused across deletes.
export const artifactFileRevisions = pgTable(
  "artifact_file_revisions",
  {
    orgId: uuid("org_id").notNull(),
    itemId: uuid("item_id").primaryKey(),
    seq: bigint("seq", { mode: "number" }).notNull(),
  },
  (t) => [
    foreignKey({
      name: "artifact_file_revisions_item_fk",
      columns: [t.orgId, t.itemId],
      foreignColumns: [items.orgId, items.id],
    }),
    check("artifact_file_revisions_seq_positive", sql`${t.seq} >= 1`),
  ],
);

export const engineRefs = pgTable(
  "engine_refs",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull(),
    itemId: uuid("item_id").notNull(),
    engine: text("engine").notNull(),
    externalId: text("external_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("engine_refs_item_engine_unique").on(t.itemId, t.engine),
    foreignKey({
      name: "engine_refs_item_fk",
      columns: [t.orgId, t.itemId],
      foreignColumns: [items.orgId, items.id],
    }),
  ],
);

// Added in 0007. Hub-owned comment threads on an item. A thread is anchored to the version it
// was started on (`version_id`, a version of the same item) and optionally to a quoted
// passage. Resolution records who resolved it (the person, the agent, or both for a delegated
// agent). deleteItem deletes an item's threads and comments in its transaction.
export const commentThreads = pgTable(
  "comment_threads",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull(),
    itemId: uuid("item_id").notNull(),
    versionId: uuid("version_id").notNull(),
    // Written alongside `anchor` until a later release drops them (0034): `quote` is the anchor's
    // text, `html_anchor` its element point, for code from before `anchor` existed.
    quote: text("quote"),
    htmlAnchor: jsonb("html_anchor").$type<LegacyHtmlCommentAnchor>(),
    // Added in 0034. Where the thread points in its version (CommentAnchor); null for a thread
    // about the whole version. Read through storedCommentAnchor, which falls back to the columns
    // above for a row an older release wrote.
    anchor: jsonb("anchor").$type<CommentAnchor>(),
    createdAt: createdAt(),
    resolvedAt: ts("resolved_at"),
    resolvedByUserId: uuid("resolved_by_user_id"),
    resolvedByAgentId: uuid("resolved_by_agent_id"),
    // Added in 0010. The latest explicit reopen (setThreadResolved(false) that changed the
    // thread; a reply that reopens sets none of these). `reopened_number` is taken from the
    // item's number sequence, shared with comments, under the item row lock. Never cleared or
    // lowered: resolving leaves it, a later reopen overwrites it with a higher number.
    reopenedNumber: integer("reopened_number"),
    reopenedAt: ts("reopened_at"),
    reopenedByUserId: uuid("reopened_by_user_id"),
    reopenedByAgentId: uuid("reopened_by_agent_id"),
  },
  (t) => [
    unique("comment_threads_org_id_unique").on(t.orgId, t.id),
    unique("comment_threads_item_id_unique").on(t.itemId, t.id),
    foreignKey({
      name: "comment_threads_item_fk",
      columns: [t.orgId, t.itemId],
      foreignColumns: [items.orgId, items.id],
    }),
    // The anchor must be a version of the same item.
    foreignKey({
      name: "comment_threads_version_same_item_fk",
      columns: [t.itemId, t.versionId],
      foreignColumns: [versions.itemId, versions.id],
    }),
    foreignKey({
      name: "comment_threads_resolved_by_user_fk",
      columns: [t.orgId, t.resolvedByUserId],
      foreignColumns: [users.orgId, users.id],
    }),
    foreignKey({
      name: "comment_threads_resolved_by_agent_fk",
      columns: [t.orgId, t.resolvedByAgentId],
      foreignColumns: [agents.orgId, agents.id],
    }),
    foreignKey({
      name: "comment_threads_reopened_by_user_fk",
      columns: [t.orgId, t.reopenedByUserId],
      foreignColumns: [users.orgId, users.id],
    }),
    foreignKey({
      name: "comment_threads_reopened_by_agent_fk",
      columns: [t.orgId, t.reopenedByAgentId],
      foreignColumns: [agents.orgId, agents.id],
    }),
    check(
      "comment_threads_reopened_by",
      sql`(${t.reopenedNumber} IS NULL AND ${t.reopenedAt} IS NULL AND ${t.reopenedByUserId} IS NULL AND ${t.reopenedByAgentId} IS NULL) OR (${t.reopenedNumber} IS NOT NULL AND ${t.reopenedNumber} >= 1 AND ${t.reopenedAt} IS NOT NULL AND (${t.reopenedByUserId} IS NOT NULL OR ${t.reopenedByAgentId} IS NOT NULL))`,
    ),
    check(
      "comment_threads_quote_length",
      sql`${t.quote} IS NULL OR char_length(${t.quote}) BETWEEN 1 AND 1000`,
    ),
    check(
      "comment_threads_resolved_by",
      sql`(${t.resolvedAt} IS NULL AND ${t.resolvedByUserId} IS NULL AND ${t.resolvedByAgentId} IS NULL) OR (${t.resolvedAt} IS NOT NULL AND (${t.resolvedByUserId} IS NOT NULL OR ${t.resolvedByAgentId} IS NOT NULL))`,
    ),
    index("comment_threads_item_created_idx").on(t.itemId, t.createdAt, t.id),
  ],
);

// Added in 0007. One comment in a thread. `number` is per item, from 1, allocated under
// the item row lock, so numbers become visible in commit order (the `wait` cursor relies on it).
// A deleted comment keeps its row with `body` null while a later comment remains. Author:
// the person (`author_user_id`, also set for a delegated agent's comment) and/or
// the agent that wrote it (`actor_agent_id`; alone for a service agent).
export const comments = pgTable(
  "comments",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull(),
    threadId: uuid("thread_id").notNull(),
    itemId: uuid("item_id").notNull(),
    number: integer("number").notNull(),
    authorUserId: uuid("author_user_id"),
    actorAgentId: uuid("actor_agent_id"),
    body: text("body"),
    createdAt: createdAt(),
    editedAt: ts("edited_at"),
    deletedAt: ts("deleted_at"),
    deletedByUserId: uuid("deleted_by_user_id"),
    deletedByAgentId: uuid("deleted_by_agent_id"),
  },
  (t) => [
    unique("comments_item_number_unique").on(t.itemId, t.number),
    foreignKey({
      name: "comments_item_fk",
      columns: [t.orgId, t.itemId],
      foreignColumns: [items.orgId, items.id],
    }),
    foreignKey({
      name: "comments_thread_fk",
      columns: [t.orgId, t.threadId],
      foreignColumns: [commentThreads.orgId, commentThreads.id],
    }),
    // The comment's item is its thread's item.
    foreignKey({
      name: "comments_thread_same_item_fk",
      columns: [t.itemId, t.threadId],
      foreignColumns: [commentThreads.itemId, commentThreads.id],
    }),
    foreignKey({
      name: "comments_author_fk",
      columns: [t.orgId, t.authorUserId],
      foreignColumns: [users.orgId, users.id],
    }),
    foreignKey({
      name: "comments_actor_agent_fk",
      columns: [t.orgId, t.actorAgentId],
      foreignColumns: [agents.orgId, agents.id],
    }),
    foreignKey({
      name: "comments_deleted_by_user_fk",
      columns: [t.orgId, t.deletedByUserId],
      foreignColumns: [users.orgId, users.id],
    }),
    foreignKey({
      name: "comments_deleted_by_agent_fk",
      columns: [t.orgId, t.deletedByAgentId],
      foreignColumns: [agents.orgId, agents.id],
    }),
    check("comments_has_author", sql`${t.authorUserId} IS NOT NULL OR ${t.actorAgentId} IS NOT NULL`),
    check("comments_number_positive", sql`${t.number} >= 1`),
    check(
      "comments_body_state",
      sql`(${t.deletedAt} IS NULL AND ${t.body} IS NOT NULL AND char_length(${t.body}) BETWEEN 1 AND 10000) OR (${t.deletedAt} IS NOT NULL AND ${t.body} IS NULL)`,
    ),
    index("comments_thread_number_idx").on(t.threadId, t.number),
  ],
);

// Added in 0008. Where one version's bytes are held by an external viewer service (provider
// `dws`: a DWS Viewer API document), as a cache: version bytes are immutable and viewer
// sessions are read-only, so the provider's copy holds nothing the hub does not have and can be
// deleted and uploaded again at any time (services/viewer-documents.ts). Not `engine_refs`,
// which is the per-item working copy of later milestones.
//
// state: `uploading` (a hub process reserved the row and holds the lease while it uploads),
// `ready` (external_id is the provider's document), `deleted` (the provider's copy is gone).
// A row with delete_requested_at set is queued for deletion at the provider (eviction, item
// deletion, an orphaned upload); the purge claims it with the same lease columns. At most one
// row per version and provider is live (not delete-requested).
export const viewerDocuments = pgTable(
  "viewer_documents",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull(),
    itemId: uuid("item_id").notNull(),
    versionId: uuid("version_id").notNull(),
    provider: text("provider").notNull(),
    externalId: text("external_id"),
    state: text("state").notNull(),
    leaseId: text("lease_id"),
    leaseUntil: ts("lease_until"),
    createdAt: createdAt(),
    uploadedAt: ts("uploaded_at"),
    lastOpenedAt: ts("last_opened_at"),
    deleteRequestedAt: ts("delete_requested_at"),
    deleteReason: text("delete_reason"),
    deleteAttempts: integer("delete_attempts").notNull().default(0),
    lastError: text("last_error"),
    deletedAt: ts("deleted_at"),
  },
  (t) => [
    foreignKey({
      name: "viewer_documents_item_fk",
      columns: [t.orgId, t.itemId],
      foreignColumns: [items.orgId, items.id],
    }),
    foreignKey({
      name: "viewer_documents_version_same_item_fk",
      columns: [t.itemId, t.versionId],
      foreignColumns: [versions.itemId, versions.id],
    }),
    check("viewer_documents_state", sql`${t.state} IN ('uploading', 'ready', 'deleted')`),
    check("viewer_documents_provider_format", sql`${t.provider} ~ '^[a-z][a-z0-9_]{0,31}$'`),
    check("viewer_documents_ready_has_id", sql`${t.state} <> 'ready' OR ${t.externalId} IS NOT NULL`),
    check("viewer_documents_deleted_state", sql`(${t.state} = 'deleted') = (${t.deletedAt} IS NOT NULL)`),
    // A deleted row is never the live one for its version.
    check(
      "viewer_documents_deleted_requested",
      sql`${t.state} <> 'deleted' OR ${t.deleteRequestedAt} IS NOT NULL`,
    ),
    check("viewer_documents_delete_attempts_nonneg", sql`${t.deleteAttempts} >= 0`),
    uniqueIndex("viewer_documents_live_unique")
      .on(t.versionId, t.provider)
      .where(sql`${t.deleteRequestedAt} IS NULL`),
    index("viewer_documents_item_idx").on(t.itemId),
    index("viewer_documents_lru_idx")
      .on(t.provider, t.lastOpenedAt)
      .where(sql`${t.state} = 'ready' AND ${t.deleteRequestedAt} IS NULL`),
    index("viewer_documents_pending_delete_idx")
      .on(t.deleteRequestedAt)
      .where(sql`${t.deleteRequestedAt} IS NOT NULL AND ${t.deletedAt} IS NULL`),
  ],
);

// Added in 0009. Documents the viewer provider lists that no live viewer_documents row knows
// ("unknown documents"), as seen by reconcileViewerDocuments (services/viewer-documents.ts):
// an upload whose answer was lost, or another tool's document on the same DWS account. They
// count toward the document cap until they are no longer listed (gone_at). They are deleted
// only when the account is declared dedicated to this hub (DWS_ACCOUNT_DEDICATED) and they are
// old enough. Account-level, not tenant data: the provider account belongs to the hub, not to
// an organisation, so this table has no org_id (the one exception to the rule above).
export const viewerUnknownDocuments = pgTable(
  "viewer_unknown_documents",
  {
    provider: text("provider").notNull(),
    externalId: text("external_id").notNull(),
    /** The provider's own creation time, when its listing gives one. */
    providerCreatedAt: ts("provider_created_at"),
    firstSeenAt: ts("first_seen_at").notNull().defaultNow(),
    /** The start (database clock) of the latest listing that showed it. */
    lastSeenAt: ts("last_seen_at").notNull(),
    /** No longer listed, now known to a row, or deleted by the hub. */
    goneAt: ts("gone_at"),
    deletedByHubAt: ts("deleted_by_hub_at"),
    leaseId: text("lease_id"),
    leaseUntil: ts("lease_until"),
    deleteAttempts: integer("delete_attempts").notNull().default(0),
    lastError: text("last_error"),
  },
  (t) => [
    primaryKey({ name: "viewer_unknown_documents_pk", columns: [t.provider, t.externalId] }),
    check("viewer_unknown_documents_provider_format", sql`${t.provider} ~ '^[a-z][a-z0-9_]{0,31}$'`),
    check(
      "viewer_unknown_documents_deleted_gone",
      sql`${t.deletedByHubAt} IS NULL OR ${t.goneAt} IS NOT NULL`,
    ),
    check("viewer_unknown_documents_attempts_nonneg", sql`${t.deleteAttempts} >= 0`),
    index("viewer_unknown_documents_present_idx").on(t.provider).where(sql`${t.goneAt} IS NULL`),
  ],
);

// Added in 0011. One row per hub post of an item into a Slack channel.
// Comments numbered above `notified_through` have not been sent to the post's thread yet; a
// worker claims the row under `lease_until` (no transaction is held across a Slack call, as
// C36 and C38), sends them, and moves the cursor. Items are tombstoned, never removed, so the
// item foreign key holds.
export const slackPosts = pgTable(
  "slack_posts",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull(),
    itemId: uuid("item_id").notNull(),
    channelId: text("channel_id").notNull(),
    messageTs: text("message_ts").notNull(),
    postedByUserId: uuid("posted_by_user_id").notNull(),
    postedByAgentId: uuid("posted_by_agent_id"),
    createdAt: createdAt(),
    notifiedThrough: integer("notified_through").notNull(),
    leaseUntil: ts("lease_until"),
    // Added in 0046: persisted retry eligibility for failed known-timestamp redactions so 20
    // older posts with channel-specific `chat.update` errors never starve newer redactions.
    redactNextAttemptAt: ts("redact_next_attempt_at"),
  },
  (t) => [
    unique("slack_posts_org_id_unique").on(t.orgId, t.id),
    unique("slack_posts_item_channel_unique").on(t.itemId, t.channelId),
    foreignKey({
      name: "slack_posts_item_fk",
      columns: [t.orgId, t.itemId],
      foreignColumns: [items.orgId, items.id],
    }),
    foreignKey({
      name: "slack_posts_posted_by_user_fk",
      columns: [t.orgId, t.postedByUserId],
      foreignColumns: [users.orgId, users.id],
    }),
    foreignKey({
      name: "slack_posts_posted_by_agent_fk",
      columns: [t.orgId, t.postedByAgentId],
      foreignColumns: [agents.orgId, agents.id],
    }),
    check("slack_posts_channel_format", sql`${t.channelId} ~ '^[CGD][A-Z0-9]{2,30}$'`),
    check("slack_posts_notified_nonneg", sql`${t.notifiedThrough} >= 0`),
    index("slack_posts_item_idx").on(t.itemId),
    index("slack_posts_org_channel_ts_idx").on(t.orgId, t.channelId, t.messageTs),
  ],
);

// Added in 0011. One row per thread reply the hub sent for a comment, so the reply can be replaced
// when the comment (or its item) is deleted. `comment_id` deliberately has no foreign key:
// deleting an item removes its comments, and the row must outlive the comment to be redacted.
export const slackCommentMessages = pgTable(
  "slack_comment_messages",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull(),
    postId: uuid("post_id").notNull(),
    commentId: uuid("comment_id").notNull(),
    commentNumber: integer("comment_number").notNull(),
    messageTs: text("message_ts").notNull(),
    withText: boolean("with_text").notNull(),
    createdAt: createdAt(),
    redactRequestedAt: ts("redact_requested_at"),
    redactedAt: ts("redacted_at"),
  },
  (t) => [
    unique("slack_comment_messages_post_comment_unique").on(t.postId, t.commentId),
    foreignKey({
      name: "slack_comment_messages_post_fk",
      columns: [t.orgId, t.postId],
      foreignColumns: [slackPosts.orgId, slackPosts.id],
    }),
    index("slack_comment_messages_post_idx").on(t.postId),
  ],
);

// Added in 0046. Durable redaction queue for duplicate Slack replies (sent with text when two
// workers overlapped a post lease). Stored separately from `slack_comment_messages` so
// `slack_comment_messages_post_comment_unique` remains intact for rolling upgrades.
export const slackDuplicateRedactions = pgTable(
  "slack_duplicate_redactions",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull(),
    postId: uuid("post_id").notNull(),
    commentId: uuid("comment_id").notNull(),
    commentNumber: integer("comment_number").notNull(),
    messageTs: text("message_ts").notNull(),
    duplicateOf: text("duplicate_of").notNull(),
    createdAt: createdAt(),
    redactedAt: ts("redacted_at"),
  },
  (t) => [
    unique("slack_duplicate_redactions_post_message_unique").on(t.postId, t.messageTs),
    foreignKey({
      name: "slack_duplicate_redactions_post_fk",
      columns: [t.orgId, t.postId],
      foreignColumns: [slackPosts.orgId, slackPosts.id],
    }),
    index("slack_duplicate_redactions_post_idx").on(t.postId),
  ],
);

// Added in 0046. Pre-send claim for an outbound Slack thread reply (`post_id`, `comment_id`).
// Persisted right before `chat.postMessage` and deleted atomically when `advanceSlackPost`
// records the reply; if a worker crashes or receives an uncertain Slack response after send,
// the next sweep recovers the reply via `conversations.replies` instead of blindly resending.
export const slackReplyClaims = pgTable(
  "slack_reply_claims",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull(),
    postId: uuid("post_id").notNull(),
    commentId: uuid("comment_id").notNull(),
    commentNumber: integer("comment_number").notNull(),
    withText: boolean("with_text").notNull(),
    state: text("state").notNull(),
    messageTs: text("message_ts"),
    recoveryAttempts: integer("recovery_attempts").notNull().default(0),
    recoveryCursor: text("recovery_cursor"),
    recoveryStartedAfterDeletion: boolean("recovery_started_after_deletion").notNull().default(false),
    deletionRetryDone: boolean("deletion_retry_done").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("slack_reply_claims_post_comment_unique").on(t.postId, t.commentId),
    foreignKey({
      name: "slack_reply_claims_post_fk",
      columns: [t.orgId, t.postId],
      foreignColumns: [slackPosts.orgId, slackPosts.id],
    }),
    index("slack_reply_claims_post_idx").on(t.postId),
    check("slack_reply_claims_state_valid", sql`${t.state} IN ('sending', 'unconfirmed', 'recovery_failed')`),
  ],
);

// Added in 0025. One row per Slack thread reply ingested as a Hub comment. Guarantees
// DB-level idempotency across Slack retries and prevents the outbound notifier from echoing an
// ingested reply back into the Slack thread it came from. `comment_id` deliberately has no
// foreign key, matching `slack_comment_messages`, so deleting an item never breaks idempotency.
export const slackInboundMessages = pgTable(
  "slack_inbound_messages",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull(),
    postId: uuid("post_id").notNull(),
    channelId: text("channel_id").notNull(),
    messageTs: text("message_ts").notNull(),
    commentId: uuid("comment_id").notNull(),
    commentNumber: integer("comment_number").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("slack_inbound_messages_org_channel_ts_unique").on(t.orgId, t.channelId, t.messageTs),
    unique("slack_inbound_messages_post_comment_unique").on(t.postId, t.commentId),
    foreignKey({
      name: "slack_inbound_messages_post_fk",
      columns: [t.orgId, t.postId],
      foreignColumns: [slackPosts.orgId, slackPosts.id],
    }),
    index("slack_inbound_messages_post_idx").on(t.postId),
  ],
);

// Added in 0044: durable queue for acknowledged Slack thread replies so a 429 cooldown or
// process restart never drops a reply after HTTP 200 has been returned to Slack.
// Updated in 0045: `item_id` (NOT NULL) associates each queued reply with its tracked item so
// manual deletion and retention purge remove pending reply bodies even when Slack is stopped, and
// `accepted_user_id` / `accepted_binding_mode` capture the Slack binding at acceptance time so
// rebinding a Slack member ID to another Hub user during an outage cannot misattribute replies.
export const slackInboundQueue = pgTable(
  "slack_inbound_queue",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id),
    itemId: uuid("item_id").notNull(),
    // Added in 0046: Slack workspace team ID that accepted this reply so switching `SLACK_TEAM_ID`
    // never lets a new workspace's worker claim or delete replies accepted by a previous workspace.
    slackTeamId: text("slack_team_id"),
    channelId: text("channel_id").notNull(),
    threadTs: text("thread_ts").notNull(),
    messageTs: text("message_ts").notNull(),
    slackUserId: text("slack_user_id").notNull(),
    acceptedUserId: uuid("accepted_user_id"),
    acceptedBindingMode: text("accepted_binding_mode").notNull(),
    // Added in 0046: admission-time commenter authorization snapshot for deferred unbound
    // email-fallback replies (`['*']` for org-wide commenter+ access, or exact unbound non-OIDC
    // commenter UUIDs; NULL for pinned/bound/legacy rows). Ensures a later grant promotion during
    // a `users.info` outage can never authorize an older deferred reply.
    deferredAuthUserIds: text("deferred_auth_user_ids").array(),
    bodyText: text("body_text").notNull(),
    eventId: text("event_id"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: ts("next_attempt_at").notNull().defaultNow(),
    leaseId: text("lease_id"),
    leaseUntil: ts("lease_until"),
    lastError: text("last_error"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("slack_inbound_queue_org_channel_ts_unique").on(t.orgId, t.channelId, t.messageTs),
    index("slack_inbound_queue_due_idx").on(t.orgId, t.nextAttemptAt),
    index("slack_inbound_queue_team_due_idx").on(t.orgId, t.slackTeamId, t.nextAttemptAt),
    index("slack_inbound_queue_item_idx").on(t.orgId, t.itemId),
    foreignKey({
      name: "slack_inbound_queue_item_fk",
      columns: [t.orgId, t.itemId],
      foreignColumns: [items.orgId, items.id],
    }),
    check("slack_inbound_queue_attempts_nonneg", sql`${t.attempts} >= 0`),
    check(
      "slack_inbound_queue_binding_mode_valid",
      sql`${t.acceptedBindingMode} IN ('bound', 'unbound', 'legacy_unverified')`,
    ),
    check(
      "slack_inbound_queue_team_or_legacy",
      sql`${t.slackTeamId} IS NOT NULL OR ${t.acceptedBindingMode} = 'legacy_unverified'`,
    ),
  ],
);

// Added in 0046: durable body-free terminal receipts for denied Slack inbound messages (such as
// mid-outage binding changes or unverified legacy queue rows). Consulted atomically during both
// webhook admission and ingestion so redelivery to another replica can never re-snapshot and
// overturn a binding-change denial.
export const slackInboundReceipts = pgTable(
  "slack_inbound_receipts",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id),
    channelId: text("channel_id").notNull(),
    messageTs: text("message_ts").notNull(),
    reason: text("reason").notNull(),
    // Added in 0046: body-free first-observation commenter eligibility snapshot carried on
    // `pending_unbound` receipts so grants made while `users.info` is in flight cannot authorize
    // an older reply on either the successful or deferred continuation path.
    deferredAuthUserIds: text("deferred_auth_user_ids").array(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ name: "slack_inbound_receipts_pk", columns: [t.orgId, t.channelId, t.messageTs] })],
);

// Review finding R4. One row per item and channel the hub has started to post to, written before
// Slack is called, so a second request for the same pair is refused instead of posting a second
// card. `posting`: the holder is calling Slack, or died meanwhile. `unconfirmed`: Slack did not
// answer (a timeout, a network error, a 5xx), so the card may be in the channel. `posted`: Slack
// took it (`message_ts`), whether or not `slack_posts` recorded it. A claim is removed only by its
// holder after Slack refused the post (nothing was posted), or by an operator who looked in the
// channel (docs/SLACK.md); it never runs out by itself. A table of its own, not a column of
// `slack_posts`, so an older hub, which reads every `slack_posts` row as a posted card, never sees
// a claim. The user and agent are for the operator; they have no foreign keys, so the table's
// migration locks `items` only.
export const slackPostClaims = pgTable(
  "slack_post_claims",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull(),
    itemId: uuid("item_id").notNull(),
    channelId: text("channel_id").notNull(),
    state: text("state").notNull(),
    messageTs: text("message_ts"),
    claimedByUserId: uuid("claimed_by_user_id").notNull(),
    claimedByAgentId: uuid("claimed_by_agent_id"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("slack_post_claims_item_channel_unique").on(t.itemId, t.channelId),
    foreignKey({
      name: "slack_post_claims_item_fk",
      columns: [t.orgId, t.itemId],
      foreignColumns: [items.orgId, items.id],
    }),
    check("slack_post_claims_state", sql`${t.state} IN ('posting', 'unconfirmed', 'posted')`),
    check("slack_post_claims_posted_ts", sql`(${t.state} = 'posted') = (${t.messageTs} IS NOT NULL)`),
    check("slack_post_claims_channel_format", sql`${t.channelId} ~ '^[CGD][A-Z0-9]{2,30}$'`),
  ],
);

// Added in 0012. Working copies for PDF markup (services/working-copies.ts):
// one row per document at the viewer provider that editors write to. At most one live row per
// item (end not requested). Unlike viewer_documents, a working copy holds markup the hub does
// not have until it is saved, so it is never evicted; its base version moves forward with each
// save. A re-key or a stale replacement ends the row and starts a new one, so each row stands
// for exactly one provider document.
export const pdfWorkingCopies = pgTable(
  "pdf_working_copies",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull(),
    itemId: uuid("item_id").notNull(),
    provider: text("provider").notNull(),
    /** Null while the upload is in flight. */
    externalId: text("external_id"),
    /** creating | ready | ended */
    state: text("state").notNull(),
    /** The version the copy's content was last equal to: where it was made from, or its last save. */
    baseVersionId: uuid("base_version_id").notNull(),
    /** sha256 of the canonical Instant JSON at the base (creation or the last save). */
    cleanStateSha256: text("clean_state_sha256"),
    leaseId: text("lease_id"),
    leaseUntil: ts("lease_until"),
    /** create | save | rekey | delete: what holds the lease. */
    leasePurpose: text("lease_purpose"),
    createdByUserId: uuid("created_by_user_id"),
    createdAt: createdAt(),
    readyAt: ts("ready_at"),
    lastSessionAt: ts("last_session_at"),
    lastSavedAt: ts("last_saved_at"),
    saves: integer("saves").notNull().default(0),
    /** A sharing change asked for this copy to move to a new document. */
    rekeyRequestedAt: ts("rekey_requested_at"),
    endRequestedAt: ts("end_requested_at"),
    endReason: text("end_reason"),
    /** The row that took over this one's markup (a re-key). */
    replacedById: uuid("replaced_by_id"),
    /**
     * A re-key's replacement document, recorded in its own commit as soon as the provider returns
     * its id and cleared at cutover or when the move gives it up (0016): a move that died
     * between the upload and the cutover leaves it here, where the next claim deletes it, the cap
     * count sees it and reconciliation knows it.
     */
    rekeyUploadExternalId: text("rekey_upload_external_id"),
    /**
     * A re-key retry's successor document, recorded in its own commit right after the provider
     * returns its id and before `replaceUpload` swaps it into `rekey_upload_external_id` and
     * queues the earlier upload (0021): even if the swap COMMIT's outcome is unknown and the
     * database stays out through cleanup, the successor remains durably tracked on the row so cap
     * accounting, reconciliation, next-claim cleanup and purge all see it.
     */
    rekeySuccessorExternalId: text("rekey_successor_external_id"),
    /**
     * A re-key that died with nothing recorded may have left an upload at the provider the hub
     * does not know of: a refusal for room keeps the copy, within the deadline (round 1).
     */
    rekeyUploadUnknown: boolean("rekey_upload_unknown").notNull().default(false),
    deleteAttempts: integer("delete_attempts").notNull().default(0),
    lastError: text("last_error"),
    endedAt: ts("ended_at"),
  },
  (t) => [
    foreignKey({
      name: "pdf_working_copies_item_fk",
      columns: [t.orgId, t.itemId],
      foreignColumns: [items.orgId, items.id],
    }),
    foreignKey({
      name: "pdf_working_copies_base_same_item_fk",
      columns: [t.itemId, t.baseVersionId],
      foreignColumns: [versions.itemId, versions.id],
    }),
    foreignKey({
      name: "pdf_working_copies_creator_fk",
      columns: [t.orgId, t.createdByUserId],
      foreignColumns: [users.orgId, users.id],
    }),
    check("pdf_working_copies_state", sql`${t.state} IN ('creating', 'ready', 'ended')`),
    check("pdf_working_copies_provider_format", sql`${t.provider} ~ '^[a-z][a-z0-9_]{0,31}$'`),
    check("pdf_working_copies_ready_has_id", sql`${t.state} <> 'ready' OR ${t.externalId} IS NOT NULL`),
    check("pdf_working_copies_ended_state", sql`(${t.state} = 'ended') = (${t.endedAt} IS NOT NULL)`),
    check(
      "pdf_working_copies_ended_requested",
      sql`${t.state} <> 'ended' OR ${t.endRequestedAt} IS NOT NULL`,
    ),
    check(
      "pdf_working_copies_lease_purpose",
      sql`${t.leasePurpose} IS NULL OR ${t.leasePurpose} IN ('create', 'save', 'rekey', 'delete')`,
    ),
    check("pdf_working_copies_saves_nonneg", sql`${t.saves} >= 0`),
    check("pdf_working_copies_delete_attempts_nonneg", sql`${t.deleteAttempts} >= 0`),
    check(
      "pdf_working_copies_clean_sha256_format",
      sql`${t.cleanStateSha256} IS NULL OR ${t.cleanStateSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    uniqueIndex("pdf_working_copies_live_unique")
      .on(t.itemId, t.provider)
      .where(sql`${t.endRequestedAt} IS NULL`),
    index("pdf_working_copies_external_idx").on(t.provider, t.externalId),
    index("pdf_working_copies_pending_end_idx")
      .on(t.endRequestedAt)
      .where(sql`${t.endRequestedAt} IS NOT NULL AND ${t.endedAt} IS NULL`),
  ],
);

/**
 * The largest Instant JSON a recorded annotation state may be (UTF-8 bytes), kept in its row.
 * A heavily marked-up PDF's state is mostly ink points: about 30 bytes a point, so 8 MiB holds
 * some 250,000 points (thousands of strokes). A state over it is not recorded; the comparison
 * then reads the cached copy as before, or says "not recorded".
 */
export const RECORDED_STATE_MAX_BYTES = 8 * 1024 * 1024;

// Added in 0014 (C72 amended). A version's annotation state as the hub learned it
// after the version was published, for a version with no `instant_json` blob of its own (an
// agent's upload): the Instant JSON read from a working copy right after it was uploaded from
// this version (`working_copy`), or from the version's cached copy by a comparison
// (`viewer_copy`). Comparisons read it instead of asking the provider again
// (services/annotation-states.ts). version_blobs stays what was published or saved.
// The text is kept in the row, not as a blob, so neither item deletion nor the blob purge needs
// to know about it, and code from before 0014 deletes items as it always did. At most one row
// per version and source: a newer working copy's state replaces the older one. A working copy's
// row wins over a cached copy's: a save from that working copy identifies the marks as that
// same document did (names, and for marks with no name, ids). No foreign key: versions are
// never deleted, so a cascade from them would never fire, and one would lock `versions` in the
// release transaction in which 0015's trigger locks `items`, the opposite order from a publish
// by the hub still serving (a deadlock). Rows are written only from a live version
// (annotation-states.ts), and a trigger on the item's tombstone deletes them (0015,
// hand-written), for deletes by any version of the code.
export const versionAnnotationStates = pgTable(
  "version_annotation_states",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull(),
    versionId: uuid("version_id").notNull(),
    /** working_copy | viewer_copy: which provider document the state was read from. */
    source: text("source").notNull(),
    /** The Instant JSON as the provider answered it (validated as a document, at most RECORDED_STATE_MAX_BYTES). */
    instantJson: text("instant_json").notNull(),
    sha256: text("sha256").notNull(),
    /** The working copy whose upload was read (source working_copy); no foreign key, provenance only. */
    workingCopyId: uuid("working_copy_id"),
    recordedAt: ts("recorded_at").notNull().defaultNow(),
  },
  (t) => [
    check("version_annotation_states_source", sql`${t.source} IN ('working_copy', 'viewer_copy')`),
    check(
      "version_annotation_states_size",
      sql`octet_length(${t.instantJson}) <= ${sql.raw(String(RECORDED_STATE_MAX_BYTES))}`,
    ),
    uniqueIndex("version_annotation_states_unique").on(t.versionId, t.source),
  ],
);

// Flat library collections (flat sets with search, no folder tree).
// Collection names are unique case-insensitively within an organisation.
export const collections = pgTable(
  "collections",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id),
    name: text("name").notNull(),
    description: text("description"),
    createdByUserId: uuid("created_by_user_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("collections_org_id_unique").on(t.orgId, t.id),
    uniqueIndex("collections_org_name_lower_unique").on(t.orgId, sql`lower(${t.name})`),
    foreignKey({
      name: "collections_created_by_fk",
      columns: [t.orgId, t.createdByUserId],
      foreignColumns: [users.orgId, users.id],
    }),
    check("collections_name_len", sql`char_length(btrim(${t.name})) BETWEEN 1 AND 80`),
    check(
      "collections_description_len",
      sql`${t.description} IS NULL OR char_length(${t.description}) <= 300`,
    ),
  ],
);

// Many-to-many membership of live items in flat collections.
export const itemCollections = pgTable(
  "item_collections",
  {
    orgId: uuid("org_id").notNull(),
    itemId: uuid("item_id").notNull(),
    collectionId: uuid("collection_id").notNull(),
    addedByUserId: uuid("added_by_user_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "item_collections_pk", columns: [t.itemId, t.collectionId] }),
    foreignKey({
      name: "item_collections_item_fk",
      columns: [t.orgId, t.itemId],
      foreignColumns: [items.orgId, items.id],
    }),
    foreignKey({
      name: "item_collections_collection_fk",
      columns: [t.orgId, t.collectionId],
      foreignColumns: [collections.orgId, collections.id],
    }),
    foreignKey({
      name: "item_collections_added_by_fk",
      columns: [t.orgId, t.addedByUserId],
      foreignColumns: [users.orgId, users.id],
    }),
    index("item_collections_org_collection_idx").on(t.orgId, t.collectionId, t.itemId),
  ],
);

// Added in 0026. Short-lived CLI device-code login sessions. Never stores raw agent
// tokens: `device_code_hash` is SHA-256 of the CLI's secret polling code, and the delegated
// agent token is minted once atomically inside `pollDeviceCode` when `status` moves from
// `approved` to `consumed`.
export const cliDeviceCodes = pgTable(
  "cli_device_codes",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id),
    deviceCodeHash: text("device_code_hash").notNull(),
    userCode: text("user_code").notNull(),
    tokenName: text("token_name").notNull(),
    scopes: text("scopes").array().notNull(),
    status: text("status").notNull().default("pending"),
    approvedByUserId: uuid("approved_by_user_id"),
    // Canonical OIDC issuer active when this code was approved (NULL when approved outside OIDC mode).
    approvedOidcIssuer: text("approved_oidc_issuer"),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
    resolvedAt: ts("resolved_at"),
    consumedAt: ts("consumed_at"),
  },
  (t) => [
    unique("cli_device_codes_device_hash_unique").on(t.deviceCodeHash),
    unique("cli_device_codes_user_code_unique").on(t.userCode),
    foreignKey({
      name: "cli_device_codes_approved_by_fk",
      columns: [t.orgId, t.approvedByUserId],
      foreignColumns: [users.orgId, users.id],
    }),
    check("cli_device_codes_status", sql`${t.status} IN ('pending', 'approved', 'denied', 'consumed')`),
    check(
      "cli_device_codes_approved_user",
      sql`${t.status} NOT IN ('approved', 'consumed') OR ${t.approvedByUserId} IS NOT NULL`,
    ),
    check("cli_device_codes_name_len", sql`char_length(btrim(${t.tokenName})) BETWEEN 1 AND 80`),
    index("cli_device_codes_expires_idx").on(t.expiresAt),
  ],
);

// Added in 0027. Formal version-pinned review/approval requests and sign-offs.
// Pinned to an exact immutable `version_id` so publishing a new version never silently carries
// over prior approvals. Decisions (`approved` / `changes_requested`) are strictly human-in-person
// only. `deleteItem` removes an item's approval rows in its transaction.
export const versionApprovals = pgTable(
  "version_approvals",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull(),
    itemId: uuid("item_id").notNull(),
    versionId: uuid("version_id").notNull(),
    reviewerUserId: uuid("reviewer_user_id").notNull(),
    requestedByUserId: uuid("requested_by_user_id"),
    requestedByAgentId: uuid("requested_by_agent_id"),
    status: text("status").notNull().default("pending"),
    note: text("note"),
    createdAt: createdAt(),
    decidedAt: ts("decided_at"),
  },
  (t) => [
    unique("version_approvals_version_reviewer_unique").on(t.versionId, t.reviewerUserId),
    foreignKey({
      name: "version_approvals_item_fk",
      columns: [t.orgId, t.itemId],
      foreignColumns: [items.orgId, items.id],
    }),
    foreignKey({
      name: "version_approvals_version_same_item_fk",
      columns: [t.itemId, t.versionId],
      foreignColumns: [versions.itemId, versions.id],
    }),
    foreignKey({
      name: "version_approvals_reviewer_fk",
      columns: [t.orgId, t.reviewerUserId],
      foreignColumns: [users.orgId, users.id],
    }),
    foreignKey({
      name: "version_approvals_requested_by_user_fk",
      columns: [t.orgId, t.requestedByUserId],
      foreignColumns: [users.orgId, users.id],
    }),
    foreignKey({
      name: "version_approvals_requested_by_agent_fk",
      columns: [t.orgId, t.requestedByAgentId],
      foreignColumns: [agents.orgId, agents.id],
    }),
    check(
      "version_approvals_status",
      sql`${t.status} IN ('pending', 'approved', 'changes_requested', 'cancelled')`,
    ),
    check("version_approvals_decided_state", sql`(${t.status} = 'pending') = (${t.decidedAt} IS NULL)`),
    check("version_approvals_note_len", sql`${t.note} IS NULL OR char_length(${t.note}) BETWEEN 1 AND 1000`),
    check(
      "version_approvals_has_requester",
      sql`${t.requestedByUserId} IS NOT NULL OR ${t.requestedByAgentId} IS NOT NULL`,
    ),
    index("version_approvals_item_version_idx").on(t.itemId, t.versionId),
  ],
);

// Guest-only disqualification. The review stays approved for internal workflows.
// An approval write can invalidate older decisions on the same version, even
// when no invitation exists. The migration trigger owns these rows.
export const guestStaleApprovals = pgTable(
  "guest_stale_approvals",
  {
    orgId: uuid("org_id").notNull(),
    versionId: uuid("version_id").notNull(),
    reviewerUserId: uuid("reviewer_user_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.versionId, t.reviewerUserId] }),
    foreignKey({
      name: "guest_stale_approvals_version_fk",
      columns: [t.orgId, t.versionId],
      foreignColumns: [versions.orgId, versions.id],
    }),
    foreignKey({
      name: "guest_stale_approvals_review_fk",
      columns: [t.versionId, t.reviewerUserId],
      foreignColumns: [versionApprovals.versionId, versionApprovals.reviewerUserId],
    }).onDelete("cascade"),
  ],
);

// Only outstanding alerts are stored. Both versions must belong to this item,
// and the earlier one must be a decision by this recipient.
export const versionAlerts = pgTable(
  "version_alerts",
  {
    orgId: uuid("org_id").notNull(),
    itemId: uuid("item_id").notNull(),
    reviewerUserId: uuid("reviewer_user_id").notNull(),
    versionId: uuid("version_id").notNull(),
    approvedVersionId: uuid("approved_version_id").notNull(),
  },
  (t) => [
    primaryKey({ name: "version_alerts_pk", columns: [t.reviewerUserId, t.versionId] }),
    index("version_alerts_item_reviewer_idx").on(t.itemId, t.reviewerUserId),
    foreignKey({
      name: "version_alerts_item_fk",
      columns: [t.orgId, t.itemId],
      foreignColumns: [items.orgId, items.id],
    }),
    foreignKey({
      name: "version_alerts_version_fk",
      columns: [t.itemId, t.versionId],
      foreignColumns: [versions.itemId, versions.id],
    }),
    foreignKey({
      name: "version_alerts_approved_version_fk",
      columns: [t.itemId, t.approvedVersionId],
      foreignColumns: [versions.itemId, versions.id],
    }),
    foreignKey({
      name: "version_alerts_approval_fk",
      columns: [t.approvedVersionId, t.reviewerUserId],
      foreignColumns: [versionApprovals.versionId, versionApprovals.reviewerUserId],
    }).onDelete("cascade"),
  ],
);

export const versionAlertMutes = pgTable(
  "version_alert_mutes",
  {
    orgId: uuid("org_id").notNull(),
    itemId: uuid("item_id").notNull(),
    reviewerUserId: uuid("reviewer_user_id").notNull(),
  },
  (t) => [
    primaryKey({ name: "version_alert_mutes_pk", columns: [t.itemId, t.reviewerUserId] }),
    foreignKey({
      name: "version_alert_mutes_item_fk",
      columns: [t.orgId, t.itemId],
      foreignColumns: [items.orgId, items.id],
    }),
    foreignKey({
      name: "version_alert_mutes_reviewer_fk",
      columns: [t.orgId, t.reviewerUserId],
      foreignColumns: [users.orgId, users.id],
    }),
  ],
);

// Added in 0028. Scoped per-item external guest invitations.
// Zero raw tokens are stored. Pinned HTML invitations preserve the approved version
// and title shown when shared. Existing invitations continue to follow the latest.
// Guests are strictly isolated to the single invited item (static-only HTML, no org directory,
// no people picker, no library listing, no internal connectors). Deleted when the item is deleted.
export const guestInvites = pgTable(
  "guest_invites",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id),
    itemId: uuid("item_id").notNull(),
    pinnedVersionId: uuid("pinned_version_id"),
    pausedAt: ts("paused_at"),
    pinnedTitle: text("pinned_title"),
    email: text("email").notNull(),
    displayName: text("display_name").notNull().default(""),
    tokenHash: text("token_hash").notNull().unique(),
    allowDownload: boolean("allow_download").notNull().default(false),
    watermarkText: text("watermark_text"),
    expiresAt: ts("expires_at").notNull(),
    revokedAt: ts("revoked_at"),
    createdByUserId: uuid("created_by_user_id").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    lastAccessedAt: ts("last_accessed_at"),
  },
  (t) => [
    foreignKey({
      name: "guest_invites_item_fk",
      columns: [t.orgId, t.itemId],
      foreignColumns: [items.orgId, items.id],
    }),
    foreignKey({
      name: "guest_invites_creator_fk",
      columns: [t.orgId, t.createdByUserId],
      foreignColumns: [users.orgId, users.id],
    }),
    foreignKey({
      name: "guest_invites_version_same_item_fk",
      columns: [t.itemId, t.pinnedVersionId],
      foreignColumns: [versions.itemId, versions.id],
    }),
    check("guest_invites_pin_complete", sql`(${t.pinnedVersionId} IS NULL) = (${t.pinnedTitle} IS NULL)`),
    check("guest_invites_token_hash_format", sql`${t.tokenHash} ~ '^[0-9a-f]{64}$'`),
    check(
      "guest_invites_watermark_len",
      sql`${t.watermarkText} IS NULL OR char_length(${t.watermarkText}) BETWEEN 1 AND 120`,
    ),
    index("guest_invites_item_idx").on(t.orgId, t.itemId),
  ],
);

// Added in 0035. Per-org runtime feature-flag overrides so internal dogfooding
// and open-source / commercial editions can share one codebase and toggle capabilities cleanly.
export const orgFeatureFlags = pgTable(
  "org_feature_flags",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id),
    flagKey: text("flag_key").notNull(),
    enabled: boolean("enabled").notNull(),
    updatedByUserId: uuid("updated_by_user_id").notNull(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("org_feature_flags_org_key_unique").on(t.orgId, t.flagKey),
    foreignKey({
      name: "org_feature_flags_updater_fk",
      columns: [t.orgId, t.updatedByUserId],
      foreignColumns: [users.orgId, users.id],
    }),
    check("org_feature_flags_key_format", sql`${t.flagKey} ~ '^[a-z][a-z0-9_]{1,63}$'`),
  ],
);

// Added in 0039. Verified mapping from (org_id, user_id, slack_team_id) -> Slack user_id so
// recycled corporate emails in Slack can never inherit a departed user's Hub identity or grants.
// Unbinding sets `slack_user_id = NULL` (keeping the row as a per-user, per-workspace enrollment
// tombstone) so offboarding a previously bound account never re-enables email-based Slack fallback.
export const slackUserBindings = pgTable(
  "slack_user_bindings",
  {
    orgId: uuid("org_id").notNull(),
    userId: uuid("user_id").notNull(),
    slackTeamId: text("slack_team_id").notNull(),
    slackUserId: text("slack_user_id"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "slack_user_bindings_pk",
      columns: [t.orgId, t.userId, t.slackTeamId],
    }),
    uniqueIndex("slack_user_bindings_active_slack_unique")
      .on(t.orgId, t.slackTeamId, t.slackUserId)
      .where(sql`${t.slackUserId} IS NOT NULL`),
    foreignKey({
      name: "slack_user_bindings_user_fk",
      columns: [t.orgId, t.userId],
      foreignColumns: [users.orgId, users.id],
    }).onDelete("cascade"),
    check("slack_user_bindings_team_id_len", sql`char_length(${t.slackTeamId}) BETWEEN 1 AND 64`),
    check(
      "slack_user_bindings_user_id_len",
      sql`${t.slackUserId} IS NULL OR char_length(${t.slackUserId}) BETWEEN 1 AND 64`,
    ),
  ],
);

// Added in 0039. Revoked/replaced Slack member IDs per org & workspace: once a Slack member ID is
// unbound or replaced, it can NEVER fall back to email-based matching for ANY Hub account until it
// is explicitly re-enrolled via `bindSlackUser`.
export const slackRevokedIdentities = pgTable(
  "slack_revoked_identities",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    slackTeamId: text("slack_team_id").notNull(),
    slackUserId: text("slack_user_id").notNull(),
    revokedAt: ts("revoked_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "slack_revoked_identities_pk",
      columns: [t.orgId, t.slackTeamId, t.slackUserId],
    }),
    check("slack_revoked_identities_team_id_len", sql`char_length(${t.slackTeamId}) BETWEEN 1 AND 64`),
    check("slack_revoked_identities_user_id_len", sql`char_length(${t.slackUserId}) BETWEEN 1 AND 64`),
  ],
);

// Added in 0046: per-(org, issuer, sub) high-water marks for OIDC sign-in ordering across both
// denials (including subjects not yet bound to any `users` row) and successful email/identity
// updates, so an older overlapping OIDC callback can never undo a newer denial or email rename.
export const oidcSubjectWatermarks = pgTable(
  "oidc_subject_watermarks",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id),
    oidcIssuer: text("oidc_issuer").notNull(),
    oidcSub: text("oidc_sub").notNull(),
    lastDeniedAt: ts("last_denied_at"),
    lastSucceededAt: ts("last_succeeded_at"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "oidc_subject_watermarks_pk",
      columns: [t.orgId, t.oidcIssuer, t.oidcSub],
    }),
  ],
);

// Added in 0040. Short-lived server-side OIDC sign-in transactions keyed by SHA-256(state) and
// bound to a small opaque browser cookie (`browser_id_hash`), supporting concurrent multi-tab
// sign-ins across replicas without hitting browser cookie size limits on long return URLs.
export const oidcTransactions = pgTable(
  "oidc_transactions",
  {
    stateHash: text("state_hash").primaryKey(),
    browserIdHash: text("browser_id_hash").notNull(),
    nonce: text("nonce").notNull(),
    codeVerifier: text("code_verifier").notNull(),
    nextPath: text("next_path").notNull(),
    // Added in 0044: bind each pending login transaction to the initiating OIDC provider and client
    // so a callback crossing a config cutover never sends code + PKCE verifier to another provider.
    issuer: text("issuer"),
    clientId: text("client_id"),
    // Added in 0046: hashed client source (IP / IPv6 /64) for per-source admission control so one
    // source's abandoned cookie-less login starts cannot exhaust OIDC capacity for other browsers,
    // plus shared fixed-slot allocation (`0..15`) coordinated across Hub replicas.
    sourceHash: text("source_hash"),
    cookieSlot: integer("cookie_slot"),
    emptyJar: boolean("empty_jar").notNull().default(false),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("oidc_transactions_browser_idx").on(t.browserIdHash, t.createdAt),
    index("oidc_transactions_source_idx").on(t.sourceHash, t.expiresAt),
    index("oidc_transactions_expires_idx").on(t.expiresAt),
    check("oidc_transactions_next_len", sql`char_length(${t.nextPath}) <= 16384`),
  ],
);

// Append-only (triggers forbid UPDATE, DELETE and TRUNCATE). item_id and version_id
// deliberately have no foreign keys: the log must outlive what it describes.
export const auditEvents = pgTable(
  "audit_events",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id),
    at: ts("at").notNull().defaultNow(),
    actorUserId: uuid("actor_user_id"),
    actorAgentId: uuid("actor_agent_id"),
    action: text("action").notNull(),
    itemId: uuid("item_id"),
    versionId: uuid("version_id"),
    outcome: auditOutcome("outcome").notNull(),
    reason: text("reason"),
    detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [
    check("audit_events_detail_small", sql`octet_length(${t.detail}::text) <= 4096`),
    index("audit_events_org_at_idx").on(t.orgId, t.at),
    index("audit_events_item_idx").on(t.itemId),
    // Added in 0003: keyset pagination of one item's audit trail, newest first.
    index("audit_events_item_at_idx").on(t.itemId, t.at, t.id),
  ],
);
