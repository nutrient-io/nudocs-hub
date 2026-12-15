CREATE TYPE "public"."agent_kind" AS ENUM('delegated', 'service');--> statement-breakpoint
CREATE TYPE "public"."audit_outcome" AS ENUM('allowed', 'denied');--> statement-breakpoint
CREATE TYPE "public"."data_class" AS ENUM('working', 'confidential', 'customer');--> statement-breakpoint
CREATE TYPE "public"."item_kind" AS ENUM('html', 'pdf', 'docx', 'xlsx');--> statement-breakpoint
CREATE TYPE "public"."link_mode" AS ENUM('restricted', 'organisation');--> statement-breakpoint
CREATE TYPE "public"."principal_type" AS ENUM('user', 'agent', 'org');--> statement-breakpoint
CREATE TYPE "public"."rendition_status" AS ENUM('pending', 'ready', 'failed');--> statement-breakpoint
CREATE TYPE "public"."role" AS ENUM('viewer', 'commenter', 'editor', 'owner');--> statement-breakpoint
CREATE TABLE "agent_tokens" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"name" text NOT NULL,
	"token_hash" text NOT NULL,
	"scopes" text[] NOT NULL,
	"resource" text,
	"issued_oidc_issuer" text,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_tokens_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "agent_tokens_org_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "agent_tokens_hash_format" CHECK ("agent_tokens"."token_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "agent_tokens_scopes_known" CHECK ("agent_tokens"."scopes" <@ ARRAY['read','comment','publish','share','audit']::text[]),
	CONSTRAINT "agent_tokens_resource_known" CHECK ("agent_tokens"."resource" IS NULL OR "agent_tokens"."resource" IN ('mcp', 'cli'))
);
--> statement-breakpoint
CREATE TABLE "agents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"kind" "agent_kind" NOT NULL,
	"user_id" uuid,
	"name" text NOT NULL,
	"created_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agents_org_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "agents_kind_user" CHECK (("agents"."kind" = 'delegated' AND "agents"."user_id" IS NOT NULL) OR ("agents"."kind" = 'service' AND "agents"."user_id" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "artifact_file_revisions" (
	"org_id" uuid NOT NULL,
	"item_id" uuid PRIMARY KEY NOT NULL,
	"seq" bigint NOT NULL,
	CONSTRAINT "artifact_file_revisions_seq_positive" CHECK ("artifact_file_revisions"."seq" >= 1)
);
--> statement-breakpoint
CREATE TABLE "artifact_files" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"seq" bigint NOT NULL,
	"name" text NOT NULL,
	"media_type" text NOT NULL,
	"blob_sha256" text NOT NULL,
	"size" integer NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "artifact_files_item_seq_unique" UNIQUE("item_id","seq"),
	CONSTRAINT "artifact_files_seq_positive" CHECK ("artifact_files"."seq" >= 1),
	CONSTRAINT "artifact_files_size_nonneg" CHECK ("artifact_files"."size" >= 0),
	CONSTRAINT "artifact_files_name_len" CHECK (char_length("artifact_files"."name") BETWEEN 1 AND 255)
);
--> statement-breakpoint
CREATE TABLE "artifact_state" (
	"org_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"key" text NOT NULL,
	"value" json NOT NULL,
	"version" bigint NOT NULL,
	"bytes" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "artifact_state_pk" PRIMARY KEY("item_id","key"),
	CONSTRAINT "artifact_state_key_format" CHECK ("artifact_state"."key" ~ '^[A-Za-z0-9._:-]{1,128}$'),
	CONSTRAINT "artifact_state_version_positive" CHECK ("artifact_state"."version" >= 1),
	CONSTRAINT "artifact_state_bytes_positive" CHECK ("artifact_state"."bytes" >= 1)
);
--> statement-breakpoint
CREATE TABLE "artifact_state_revisions" (
	"org_id" uuid NOT NULL,
	"item_id" uuid PRIMARY KEY NOT NULL,
	"revision" bigint NOT NULL,
	CONSTRAINT "artifact_state_revisions_positive" CHECK ("artifact_state_revisions"."revision" >= 1)
);
--> statement-breakpoint
CREATE TABLE "audit_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_user_id" uuid,
	"actor_agent_id" uuid,
	"action" text NOT NULL,
	"item_id" uuid,
	"version_id" uuid,
	"outcome" "audit_outcome" NOT NULL,
	"reason" text,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "audit_events_detail_small" CHECK (octet_length("audit_events"."detail"::text) <= 4096)
);
--> statement-breakpoint
CREATE TABLE "blob_purges" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"sha256" text NOT NULL,
	"storage_key" text NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"delete_lease_id" text,
	"delete_lease_until" timestamp with time zone,
	CONSTRAINT "blob_purges_sha256_format" CHECK ("blob_purges"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "blob_purges_attempts_nonneg" CHECK ("blob_purges"."attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "blob_uploads" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"sha256" text NOT NULL,
	"storage_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "blob_uploads_sha256_format" CHECK ("blob_uploads"."sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "blobs" (
	"org_id" uuid NOT NULL,
	"sha256" text NOT NULL,
	"size" bigint NOT NULL,
	"media_type" text NOT NULL,
	"storage_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "blobs_pk" PRIMARY KEY("org_id","sha256"),
	CONSTRAINT "blobs_sha256_format" CHECK ("blobs"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "blobs_size_nonneg" CHECK ("blobs"."size" >= 0)
);
--> statement-breakpoint
CREATE TABLE "capability_grants" (
	"org_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"capability" text NOT NULL,
	"approved_by_user_id" uuid NOT NULL,
	"approved_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "capability_grants_pk" PRIMARY KEY("item_id","capability"),
	CONSTRAINT "capability_grants_capability_format" CHECK ("capability_grants"."capability" ~ '^(state|files|viewer|ai|connector:[a-z0-9][a-z0-9-]{0,63})$')
);
--> statement-breakpoint
CREATE TABLE "cli_device_codes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"device_code_hash" text NOT NULL,
	"user_code" text NOT NULL,
	"token_name" text NOT NULL,
	"scopes" text[] NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"approved_by_user_id" uuid,
	"approved_oidc_issuer" text,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "cli_device_codes_device_hash_unique" UNIQUE("device_code_hash"),
	CONSTRAINT "cli_device_codes_user_code_unique" UNIQUE("user_code"),
	CONSTRAINT "cli_device_codes_status" CHECK ("cli_device_codes"."status" IN ('pending', 'approved', 'denied', 'consumed')),
	CONSTRAINT "cli_device_codes_approved_user" CHECK ("cli_device_codes"."status" NOT IN ('approved', 'consumed') OR "cli_device_codes"."approved_by_user_id" IS NOT NULL),
	CONSTRAINT "cli_device_codes_name_len" CHECK (char_length(btrim("cli_device_codes"."token_name")) BETWEEN 1 AND 80)
);
--> statement-breakpoint
CREATE TABLE "collections" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"created_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "collections_org_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "collections_name_len" CHECK (char_length(btrim("collections"."name")) BETWEEN 1 AND 80),
	CONSTRAINT "collections_description_len" CHECK ("collections"."description" IS NULL OR char_length("collections"."description") <= 300)
);
--> statement-breakpoint
CREATE TABLE "comment_threads" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"quote" text,
	"html_anchor" jsonb,
	"anchor" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_by_user_id" uuid,
	"resolved_by_agent_id" uuid,
	"reopened_number" integer,
	"reopened_at" timestamp with time zone,
	"reopened_by_user_id" uuid,
	"reopened_by_agent_id" uuid,
	CONSTRAINT "comment_threads_org_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "comment_threads_item_id_unique" UNIQUE("item_id","id"),
	CONSTRAINT "comment_threads_reopened_by" CHECK (("comment_threads"."reopened_number" IS NULL AND "comment_threads"."reopened_at" IS NULL AND "comment_threads"."reopened_by_user_id" IS NULL AND "comment_threads"."reopened_by_agent_id" IS NULL) OR ("comment_threads"."reopened_number" IS NOT NULL AND "comment_threads"."reopened_number" >= 1 AND "comment_threads"."reopened_at" IS NOT NULL AND ("comment_threads"."reopened_by_user_id" IS NOT NULL OR "comment_threads"."reopened_by_agent_id" IS NOT NULL))),
	CONSTRAINT "comment_threads_quote_length" CHECK ("comment_threads"."quote" IS NULL OR char_length("comment_threads"."quote") BETWEEN 1 AND 1000),
	CONSTRAINT "comment_threads_resolved_by" CHECK (("comment_threads"."resolved_at" IS NULL AND "comment_threads"."resolved_by_user_id" IS NULL AND "comment_threads"."resolved_by_agent_id" IS NULL) OR ("comment_threads"."resolved_at" IS NOT NULL AND ("comment_threads"."resolved_by_user_id" IS NOT NULL OR "comment_threads"."resolved_by_agent_id" IS NOT NULL)))
);
--> statement-breakpoint
CREATE TABLE "comments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"author_user_id" uuid,
	"actor_agent_id" uuid,
	"body" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"edited_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"deleted_by_user_id" uuid,
	"deleted_by_agent_id" uuid,
	CONSTRAINT "comments_item_number_unique" UNIQUE("item_id","number"),
	CONSTRAINT "comments_has_author" CHECK ("comments"."author_user_id" IS NOT NULL OR "comments"."actor_agent_id" IS NOT NULL),
	CONSTRAINT "comments_number_positive" CHECK ("comments"."number" >= 1),
	CONSTRAINT "comments_body_state" CHECK (("comments"."deleted_at" IS NULL AND "comments"."body" IS NOT NULL AND char_length("comments"."body") BETWEEN 1 AND 10000) OR ("comments"."deleted_at" IS NOT NULL AND "comments"."body" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "engine_refs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"engine" text NOT NULL,
	"external_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "engine_refs_item_engine_unique" UNIQUE("item_id","engine")
);
--> statement-breakpoint
CREATE TABLE "grants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"principal_type" "principal_type" NOT NULL,
	"principal_id" uuid NOT NULL,
	"role" "role" NOT NULL,
	"granted_by_user_id" uuid NOT NULL,
	"granted_by_agent_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "grants_item_principal_unique" UNIQUE("item_id","principal_type","principal_id")
);
--> statement-breakpoint
CREATE TABLE "guest_invites" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"email" text NOT NULL,
	"display_name" text DEFAULT '' NOT NULL,
	"token_hash" text NOT NULL,
	"allow_download" boolean DEFAULT false NOT NULL,
	"watermark_text" text,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_accessed_at" timestamp with time zone,
	CONSTRAINT "guest_invites_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "guest_invites_token_hash_format" CHECK ("guest_invites"."token_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "guest_invites_watermark_len" CHECK ("guest_invites"."watermark_text" IS NULL OR char_length("guest_invites"."watermark_text") BETWEEN 1 AND 120)
);
--> statement-breakpoint
CREATE TABLE "item_collections" (
	"org_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"collection_id" uuid NOT NULL,
	"added_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "item_collections_pk" PRIMARY KEY("item_id","collection_id")
);
--> statement-breakpoint
CREATE TABLE "items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"kind" "item_kind" NOT NULL,
	"title" text NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"data_class" "data_class" DEFAULT 'working' NOT NULL,
	"link_mode" "link_mode" DEFAULT 'restricted' NOT NULL,
	"link_role" "role",
	"current_version_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"html_interactive" boolean DEFAULT false NOT NULL,
	"comment_number_floor" integer DEFAULT 0 NOT NULL,
	"comment_revision" integer DEFAULT 0 NOT NULL,
	"approval_revision" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "items_org_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "items_link_role" CHECK (("items"."link_mode" = 'restricted' AND "items"."link_role" IS NULL) OR ("items"."link_mode" = 'organisation' AND "items"."link_role" IS NOT NULL AND "items"."link_role" <> 'owner'))
);
--> statement-breakpoint
CREATE TABLE "oauth_auth_codes" (
	"code_hash" text PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "oauth_auth_codes_hash_format" CHECK ("oauth_auth_codes"."code_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "oauth_used_codes" (
	"code_hash" text PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "oauth_used_codes_hash_format" CHECK ("oauth_used_codes"."code_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "oidc_subject_watermarks" (
	"org_id" uuid NOT NULL,
	"oidc_issuer" text NOT NULL,
	"oidc_sub" text NOT NULL,
	"last_denied_at" timestamp with time zone,
	"last_succeeded_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "oidc_subject_watermarks_pk" PRIMARY KEY("org_id","oidc_issuer","oidc_sub")
);
--> statement-breakpoint
CREATE TABLE "oidc_transactions" (
	"state_hash" text PRIMARY KEY NOT NULL,
	"browser_id_hash" text NOT NULL,
	"nonce" text NOT NULL,
	"code_verifier" text NOT NULL,
	"next_path" text NOT NULL,
	"issuer" text,
	"client_id" text,
	"source_hash" text,
	"cookie_slot" integer,
	"empty_jar" boolean DEFAULT false NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "oidc_transactions_next_len" CHECK (char_length("oidc_transactions"."next_path") <= 16384)
);
--> statement-breakpoint
CREATE TABLE "org_feature_flags" (
	"org_id" uuid NOT NULL,
	"flag_key" text NOT NULL,
	"enabled" boolean NOT NULL,
	"updated_by_user_id" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "org_feature_flags_org_key_unique" UNIQUE("org_id","flag_key"),
	CONSTRAINT "org_feature_flags_key_format" CHECK ("org_feature_flags"."flag_key" ~ '^[a-z][a-z0-9_]{1,63}$')
);
--> statement-breakpoint
CREATE TABLE "orgs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "orgs_org_id_is_id" CHECK ("orgs"."org_id" = "orgs"."id")
);
--> statement-breakpoint
CREATE TABLE "pdf_working_copies" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"external_id" text,
	"state" text NOT NULL,
	"base_version_id" uuid NOT NULL,
	"clean_state_sha256" text,
	"lease_id" text,
	"lease_until" timestamp with time zone,
	"lease_purpose" text,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ready_at" timestamp with time zone,
	"last_session_at" timestamp with time zone,
	"last_saved_at" timestamp with time zone,
	"saves" integer DEFAULT 0 NOT NULL,
	"rekey_requested_at" timestamp with time zone,
	"end_requested_at" timestamp with time zone,
	"end_reason" text,
	"replaced_by_id" uuid,
	"rekey_upload_external_id" text,
	"rekey_successor_external_id" text,
	"rekey_upload_unknown" boolean DEFAULT false NOT NULL,
	"delete_attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"ended_at" timestamp with time zone,
	CONSTRAINT "pdf_working_copies_state" CHECK ("pdf_working_copies"."state" IN ('creating', 'ready', 'ended')),
	CONSTRAINT "pdf_working_copies_provider_format" CHECK ("pdf_working_copies"."provider" ~ '^[a-z][a-z0-9_]{0,31}$'),
	CONSTRAINT "pdf_working_copies_ready_has_id" CHECK ("pdf_working_copies"."state" <> 'ready' OR "pdf_working_copies"."external_id" IS NOT NULL),
	CONSTRAINT "pdf_working_copies_ended_state" CHECK (("pdf_working_copies"."state" = 'ended') = ("pdf_working_copies"."ended_at" IS NOT NULL)),
	CONSTRAINT "pdf_working_copies_ended_requested" CHECK ("pdf_working_copies"."state" <> 'ended' OR "pdf_working_copies"."end_requested_at" IS NOT NULL),
	CONSTRAINT "pdf_working_copies_lease_purpose" CHECK ("pdf_working_copies"."lease_purpose" IS NULL OR "pdf_working_copies"."lease_purpose" IN ('create', 'save', 'rekey', 'delete')),
	CONSTRAINT "pdf_working_copies_saves_nonneg" CHECK ("pdf_working_copies"."saves" >= 0),
	CONSTRAINT "pdf_working_copies_delete_attempts_nonneg" CHECK ("pdf_working_copies"."delete_attempts" >= 0),
	CONSTRAINT "pdf_working_copies_clean_sha256_format" CHECK ("pdf_working_copies"."clean_state_sha256" IS NULL OR "pdf_working_copies"."clean_state_sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "publish_upload_tickets" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"source_token_id" uuid,
	"issued_auth_mode" text,
	"kind" "item_kind" NOT NULL,
	"title" text NOT NULL,
	"message" text,
	"data_class" "data_class" NOT NULL,
	"capabilities" text[],
	"file_size" bigint NOT NULL,
	"file_sha256" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"item_id" uuid,
	"version_id" uuid,
	CONSTRAINT "publish_upload_tickets_size_positive" CHECK ("publish_upload_tickets"."file_size" > 0),
	CONSTRAINT "publish_upload_tickets_complete_receipt" CHECK (("publish_upload_tickets"."item_id" IS NULL) = ("publish_upload_tickets"."version_id" IS NULL)),
	CONSTRAINT "publish_upload_tickets_auth_mode_valid" CHECK ("publish_upload_tickets"."issued_auth_mode" IS NULL OR "publish_upload_tickets"."issued_auth_mode" IN ('dev', 'cloudflare-access', 'oidc'))
);
--> statement-breakpoint
CREATE TABLE "renditions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"producer" text NOT NULL,
	"producer_version" text NOT NULL,
	"blob_sha256" text,
	"status" "rendition_status" DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"media_type" text,
	"lease_id" text,
	"lease_until" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"retry_after" timestamp with time zone,
	CONSTRAINT "renditions_key_unique" UNIQUE("version_id","kind","producer","producer_version"),
	CONSTRAINT "renditions_attempts_nonneg" CHECK ("renditions"."attempts" >= 0),
	CONSTRAINT "renditions_ready_has_blob" CHECK ("renditions"."status" <> 'ready' OR "renditions"."blob_sha256" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "slack_comment_messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"post_id" uuid NOT NULL,
	"comment_id" uuid NOT NULL,
	"comment_number" integer NOT NULL,
	"message_ts" text NOT NULL,
	"with_text" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"redact_requested_at" timestamp with time zone,
	"redacted_at" timestamp with time zone,
	CONSTRAINT "slack_comment_messages_post_comment_unique" UNIQUE("post_id","comment_id")
);
--> statement-breakpoint
CREATE TABLE "slack_duplicate_redactions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"post_id" uuid NOT NULL,
	"comment_id" uuid NOT NULL,
	"comment_number" integer NOT NULL,
	"message_ts" text NOT NULL,
	"duplicate_of" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"redacted_at" timestamp with time zone,
	CONSTRAINT "slack_duplicate_redactions_post_message_unique" UNIQUE("post_id","message_ts")
);
--> statement-breakpoint
CREATE TABLE "slack_inbound_messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"post_id" uuid NOT NULL,
	"channel_id" text NOT NULL,
	"message_ts" text NOT NULL,
	"comment_id" uuid NOT NULL,
	"comment_number" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_inbound_messages_org_channel_ts_unique" UNIQUE("org_id","channel_id","message_ts"),
	CONSTRAINT "slack_inbound_messages_post_comment_unique" UNIQUE("post_id","comment_id")
);
--> statement-breakpoint
CREATE TABLE "slack_inbound_queue" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"slack_team_id" text,
	"channel_id" text NOT NULL,
	"thread_ts" text NOT NULL,
	"message_ts" text NOT NULL,
	"slack_user_id" text NOT NULL,
	"accepted_user_id" uuid,
	"accepted_binding_mode" text NOT NULL,
	"deferred_auth_user_ids" text[],
	"body_text" text NOT NULL,
	"event_id" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_id" text,
	"lease_until" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_inbound_queue_org_channel_ts_unique" UNIQUE("org_id","channel_id","message_ts"),
	CONSTRAINT "slack_inbound_queue_attempts_nonneg" CHECK ("slack_inbound_queue"."attempts" >= 0),
	CONSTRAINT "slack_inbound_queue_binding_mode_valid" CHECK ("slack_inbound_queue"."accepted_binding_mode" IN ('bound', 'unbound', 'legacy_unverified')),
	CONSTRAINT "slack_inbound_queue_team_or_legacy" CHECK ("slack_inbound_queue"."slack_team_id" IS NOT NULL OR "slack_inbound_queue"."accepted_binding_mode" = 'legacy_unverified')
);
--> statement-breakpoint
CREATE TABLE "slack_inbound_receipts" (
	"org_id" uuid NOT NULL,
	"channel_id" text NOT NULL,
	"message_ts" text NOT NULL,
	"reason" text NOT NULL,
	"deferred_auth_user_ids" text[],
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_inbound_receipts_pk" PRIMARY KEY("org_id","channel_id","message_ts")
);
--> statement-breakpoint
CREATE TABLE "slack_post_claims" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"channel_id" text NOT NULL,
	"state" text NOT NULL,
	"message_ts" text,
	"claimed_by_user_id" uuid NOT NULL,
	"claimed_by_agent_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_post_claims_item_channel_unique" UNIQUE("item_id","channel_id"),
	CONSTRAINT "slack_post_claims_state" CHECK ("slack_post_claims"."state" IN ('posting', 'unconfirmed', 'posted')),
	CONSTRAINT "slack_post_claims_posted_ts" CHECK (("slack_post_claims"."state" = 'posted') = ("slack_post_claims"."message_ts" IS NOT NULL)),
	CONSTRAINT "slack_post_claims_channel_format" CHECK ("slack_post_claims"."channel_id" ~ '^[CGD][A-Z0-9]{2,30}$')
);
--> statement-breakpoint
CREATE TABLE "slack_posts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"channel_id" text NOT NULL,
	"message_ts" text NOT NULL,
	"posted_by_user_id" uuid NOT NULL,
	"posted_by_agent_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"notified_through" integer NOT NULL,
	"lease_until" timestamp with time zone,
	"redact_next_attempt_at" timestamp with time zone,
	CONSTRAINT "slack_posts_org_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "slack_posts_item_channel_unique" UNIQUE("item_id","channel_id"),
	CONSTRAINT "slack_posts_channel_format" CHECK ("slack_posts"."channel_id" ~ '^[CGD][A-Z0-9]{2,30}$'),
	CONSTRAINT "slack_posts_notified_nonneg" CHECK ("slack_posts"."notified_through" >= 0)
);
--> statement-breakpoint
CREATE TABLE "slack_reply_claims" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"post_id" uuid NOT NULL,
	"comment_id" uuid NOT NULL,
	"comment_number" integer NOT NULL,
	"with_text" boolean NOT NULL,
	"state" text NOT NULL,
	"message_ts" text,
	"recovery_attempts" integer DEFAULT 0 NOT NULL,
	"recovery_cursor" text,
	"recovery_started_after_deletion" boolean DEFAULT false NOT NULL,
	"deletion_retry_done" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_reply_claims_post_comment_unique" UNIQUE("post_id","comment_id"),
	CONSTRAINT "slack_reply_claims_state_valid" CHECK ("slack_reply_claims"."state" IN ('sending', 'unconfirmed', 'recovery_failed'))
);
--> statement-breakpoint
CREATE TABLE "slack_revoked_identities" (
	"org_id" uuid NOT NULL,
	"slack_team_id" text NOT NULL,
	"slack_user_id" text NOT NULL,
	"revoked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_revoked_identities_pk" PRIMARY KEY("org_id","slack_team_id","slack_user_id"),
	CONSTRAINT "slack_revoked_identities_team_id_len" CHECK (char_length("slack_revoked_identities"."slack_team_id") BETWEEN 1 AND 64),
	CONSTRAINT "slack_revoked_identities_user_id_len" CHECK (char_length("slack_revoked_identities"."slack_user_id") BETWEEN 1 AND 64)
);
--> statement-breakpoint
CREATE TABLE "slack_user_bindings" (
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"slack_team_id" text NOT NULL,
	"slack_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_user_bindings_pk" PRIMARY KEY("org_id","user_id","slack_team_id"),
	CONSTRAINT "slack_user_bindings_team_id_len" CHECK (char_length("slack_user_bindings"."slack_team_id") BETWEEN 1 AND 64),
	CONSTRAINT "slack_user_bindings_user_id_len" CHECK ("slack_user_bindings"."slack_user_id" IS NULL OR char_length("slack_user_bindings"."slack_user_id") BETWEEN 1 AND 64)
);
--> statement-breakpoint
CREATE TABLE "update_upload_tickets" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"source_token_id" uuid,
	"issued_auth_mode" text,
	"item_id" uuid NOT NULL,
	"kind" "item_kind" NOT NULL,
	"message" text,
	"base_version_id" uuid,
	"capabilities" text[],
	"file_size" bigint NOT NULL,
	"file_sha256" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"version_id" uuid,
	CONSTRAINT "update_upload_tickets_size_positive" CHECK ("update_upload_tickets"."file_size" > 0)
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"email" text NOT NULL,
	"display_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"signed_in_at" timestamp with time zone,
	"invited_by_user_id" uuid,
	"oidc_issuer" text,
	"oidc_sub" text,
	"session_generation" integer DEFAULT 0 NOT NULL,
	"oidc_denied_at" timestamp with time zone,
	CONSTRAINT "users_org_email_unique" UNIQUE("org_id","email"),
	CONSTRAINT "users_org_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "users_email_lowercase" CHECK ("users"."email" = lower("users"."email")),
	CONSTRAINT "users_oidc_subject_pair" CHECK (("users"."oidc_issuer" IS NULL) = ("users"."oidc_sub" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "version_annotation_states" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"source" text NOT NULL,
	"instant_json" text NOT NULL,
	"sha256" text NOT NULL,
	"working_copy_id" uuid,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "version_annotation_states_source" CHECK ("version_annotation_states"."source" IN ('working_copy', 'viewer_copy')),
	CONSTRAINT "version_annotation_states_size" CHECK (octet_length("version_annotation_states"."instant_json") <= 8388608)
);
--> statement-breakpoint
CREATE TABLE "version_approvals" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"reviewer_user_id" uuid NOT NULL,
	"requested_by_user_id" uuid,
	"requested_by_agent_id" uuid,
	"status" text DEFAULT 'pending' NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	CONSTRAINT "version_approvals_version_reviewer_unique" UNIQUE("version_id","reviewer_user_id"),
	CONSTRAINT "version_approvals_status" CHECK ("version_approvals"."status" IN ('pending', 'approved', 'changes_requested', 'cancelled')),
	CONSTRAINT "version_approvals_decided_state" CHECK (("version_approvals"."status" = 'pending') = ("version_approvals"."decided_at" IS NULL)),
	CONSTRAINT "version_approvals_note_len" CHECK ("version_approvals"."note" IS NULL OR char_length("version_approvals"."note") BETWEEN 1 AND 1000),
	CONSTRAINT "version_approvals_has_requester" CHECK ("version_approvals"."requested_by_user_id" IS NOT NULL OR "version_approvals"."requested_by_agent_id" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "version_blobs" (
	"org_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"role" text NOT NULL,
	"blob_sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "version_blobs_pk" PRIMARY KEY("version_id","role"),
	CONSTRAINT "version_blobs_role_format" CHECK ("version_blobs"."role" ~ '^[a-z][a-z0-9_]{0,63}$')
);
--> statement-breakpoint
CREATE TABLE "versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"parent_version_id" uuid,
	"author_user_id" uuid NOT NULL,
	"actor_agent_id" uuid,
	"message" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "versions_item_number_unique" UNIQUE("item_id","number"),
	CONSTRAINT "versions_item_id_unique" UNIQUE("item_id","id"),
	CONSTRAINT "versions_org_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "versions_number_positive" CHECK ("versions"."number" >= 1)
);
--> statement-breakpoint
CREATE TABLE "viewer_documents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"external_id" text,
	"state" text NOT NULL,
	"lease_id" text,
	"lease_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"uploaded_at" timestamp with time zone,
	"last_opened_at" timestamp with time zone,
	"delete_requested_at" timestamp with time zone,
	"delete_reason" text,
	"delete_attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "viewer_documents_state" CHECK ("viewer_documents"."state" IN ('uploading', 'ready', 'deleted')),
	CONSTRAINT "viewer_documents_provider_format" CHECK ("viewer_documents"."provider" ~ '^[a-z][a-z0-9_]{0,31}$'),
	CONSTRAINT "viewer_documents_ready_has_id" CHECK ("viewer_documents"."state" <> 'ready' OR "viewer_documents"."external_id" IS NOT NULL),
	CONSTRAINT "viewer_documents_deleted_state" CHECK (("viewer_documents"."state" = 'deleted') = ("viewer_documents"."deleted_at" IS NOT NULL)),
	CONSTRAINT "viewer_documents_deleted_requested" CHECK ("viewer_documents"."state" <> 'deleted' OR "viewer_documents"."delete_requested_at" IS NOT NULL),
	CONSTRAINT "viewer_documents_delete_attempts_nonneg" CHECK ("viewer_documents"."delete_attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "viewer_unknown_documents" (
	"provider" text NOT NULL,
	"external_id" text NOT NULL,
	"provider_created_at" timestamp with time zone,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"gone_at" timestamp with time zone,
	"deleted_by_hub_at" timestamp with time zone,
	"lease_id" text,
	"lease_until" timestamp with time zone,
	"delete_attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	CONSTRAINT "viewer_unknown_documents_pk" PRIMARY KEY("provider","external_id"),
	CONSTRAINT "viewer_unknown_documents_provider_format" CHECK ("viewer_unknown_documents"."provider" ~ '^[a-z][a-z0-9_]{0,31}$'),
	CONSTRAINT "viewer_unknown_documents_deleted_gone" CHECK ("viewer_unknown_documents"."deleted_by_hub_at" IS NULL OR "viewer_unknown_documents"."gone_at" IS NOT NULL),
	CONSTRAINT "viewer_unknown_documents_attempts_nonneg" CHECK ("viewer_unknown_documents"."delete_attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "agent_tokens" ADD CONSTRAINT "agent_tokens_agent_fk" FOREIGN KEY ("org_id","agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_org_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_user_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_created_by_fk" FOREIGN KEY ("org_id","created_by_user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifact_file_revisions" ADD CONSTRAINT "artifact_file_revisions_item_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."items"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifact_files" ADD CONSTRAINT "artifact_files_item_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."items"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifact_files" ADD CONSTRAINT "artifact_files_blob_fk" FOREIGN KEY ("org_id","blob_sha256") REFERENCES "public"."blobs"("org_id","sha256") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifact_files" ADD CONSTRAINT "artifact_files_created_by_fk" FOREIGN KEY ("org_id","created_by_user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifact_state" ADD CONSTRAINT "artifact_state_item_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."items"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifact_state_revisions" ADD CONSTRAINT "artifact_state_revisions_item_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."items"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "blob_purges" ADD CONSTRAINT "blob_purges_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "blob_uploads" ADD CONSTRAINT "blob_uploads_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "blobs" ADD CONSTRAINT "blobs_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capability_grants" ADD CONSTRAINT "capability_grants_item_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."items"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capability_grants" ADD CONSTRAINT "capability_grants_approved_by_fk" FOREIGN KEY ("org_id","approved_by_user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cli_device_codes" ADD CONSTRAINT "cli_device_codes_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cli_device_codes" ADD CONSTRAINT "cli_device_codes_approved_by_fk" FOREIGN KEY ("org_id","approved_by_user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collections" ADD CONSTRAINT "collections_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collections" ADD CONSTRAINT "collections_created_by_fk" FOREIGN KEY ("org_id","created_by_user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comment_threads" ADD CONSTRAINT "comment_threads_item_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."items"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comment_threads" ADD CONSTRAINT "comment_threads_version_same_item_fk" FOREIGN KEY ("item_id","version_id") REFERENCES "public"."versions"("item_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comment_threads" ADD CONSTRAINT "comment_threads_resolved_by_user_fk" FOREIGN KEY ("org_id","resolved_by_user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comment_threads" ADD CONSTRAINT "comment_threads_resolved_by_agent_fk" FOREIGN KEY ("org_id","resolved_by_agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comment_threads" ADD CONSTRAINT "comment_threads_reopened_by_user_fk" FOREIGN KEY ("org_id","reopened_by_user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comment_threads" ADD CONSTRAINT "comment_threads_reopened_by_agent_fk" FOREIGN KEY ("org_id","reopened_by_agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_item_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."items"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_thread_fk" FOREIGN KEY ("org_id","thread_id") REFERENCES "public"."comment_threads"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_thread_same_item_fk" FOREIGN KEY ("item_id","thread_id") REFERENCES "public"."comment_threads"("item_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_author_fk" FOREIGN KEY ("org_id","author_user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_actor_agent_fk" FOREIGN KEY ("org_id","actor_agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_deleted_by_user_fk" FOREIGN KEY ("org_id","deleted_by_user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_deleted_by_agent_fk" FOREIGN KEY ("org_id","deleted_by_agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "engine_refs" ADD CONSTRAINT "engine_refs_item_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."items"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "grants" ADD CONSTRAINT "grants_item_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."items"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "grants" ADD CONSTRAINT "grants_granted_by_fk" FOREIGN KEY ("org_id","granted_by_user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "grants" ADD CONSTRAINT "grants_granted_by_agent_fk" FOREIGN KEY ("org_id","granted_by_agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guest_invites" ADD CONSTRAINT "guest_invites_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guest_invites" ADD CONSTRAINT "guest_invites_item_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."items"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guest_invites" ADD CONSTRAINT "guest_invites_creator_fk" FOREIGN KEY ("org_id","created_by_user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "item_collections" ADD CONSTRAINT "item_collections_item_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."items"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "item_collections" ADD CONSTRAINT "item_collections_collection_fk" FOREIGN KEY ("org_id","collection_id") REFERENCES "public"."collections"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "item_collections" ADD CONSTRAINT "item_collections_added_by_fk" FOREIGN KEY ("org_id","added_by_user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "items" ADD CONSTRAINT "items_org_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "items" ADD CONSTRAINT "items_owner_fk" FOREIGN KEY ("org_id","owner_user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "items" ADD CONSTRAINT "items_current_version_fk" FOREIGN KEY ("id","current_version_id") REFERENCES "public"."versions"("item_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_auth_codes" ADD CONSTRAINT "oauth_auth_codes_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_used_codes" ADD CONSTRAINT "oauth_used_codes_org_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oidc_subject_watermarks" ADD CONSTRAINT "oidc_subject_watermarks_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_feature_flags" ADD CONSTRAINT "org_feature_flags_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_feature_flags" ADD CONSTRAINT "org_feature_flags_updater_fk" FOREIGN KEY ("org_id","updated_by_user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pdf_working_copies" ADD CONSTRAINT "pdf_working_copies_item_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."items"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pdf_working_copies" ADD CONSTRAINT "pdf_working_copies_base_same_item_fk" FOREIGN KEY ("item_id","base_version_id") REFERENCES "public"."versions"("item_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pdf_working_copies" ADD CONSTRAINT "pdf_working_copies_creator_fk" FOREIGN KEY ("org_id","created_by_user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publish_upload_tickets" ADD CONSTRAINT "publish_upload_tickets_agent_fk" FOREIGN KEY ("org_id","agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publish_upload_tickets" ADD CONSTRAINT "publish_upload_tickets_user_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."users"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publish_upload_tickets" ADD CONSTRAINT "publish_upload_tickets_source_fk" FOREIGN KEY ("org_id","source_token_id") REFERENCES "public"."agent_tokens"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publish_upload_tickets" ADD CONSTRAINT "publish_upload_tickets_item_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."items"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publish_upload_tickets" ADD CONSTRAINT "publish_upload_tickets_version_fk" FOREIGN KEY ("org_id","version_id") REFERENCES "public"."versions"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "renditions" ADD CONSTRAINT "renditions_version_fk" FOREIGN KEY ("org_id","version_id") REFERENCES "public"."versions"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "renditions" ADD CONSTRAINT "renditions_blob_fk" FOREIGN KEY ("org_id","blob_sha256") REFERENCES "public"."blobs"("org_id","sha256") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_comment_messages" ADD CONSTRAINT "slack_comment_messages_post_fk" FOREIGN KEY ("org_id","post_id") REFERENCES "public"."slack_posts"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_duplicate_redactions" ADD CONSTRAINT "slack_duplicate_redactions_post_fk" FOREIGN KEY ("org_id","post_id") REFERENCES "public"."slack_posts"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_inbound_messages" ADD CONSTRAINT "slack_inbound_messages_post_fk" FOREIGN KEY ("org_id","post_id") REFERENCES "public"."slack_posts"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_inbound_queue" ADD CONSTRAINT "slack_inbound_queue_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_inbound_queue" ADD CONSTRAINT "slack_inbound_queue_item_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."items"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_inbound_receipts" ADD CONSTRAINT "slack_inbound_receipts_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_post_claims" ADD CONSTRAINT "slack_post_claims_item_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."items"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_posts" ADD CONSTRAINT "slack_posts_item_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."items"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_posts" ADD CONSTRAINT "slack_posts_posted_by_user_fk" FOREIGN KEY ("org_id","posted_by_user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_posts" ADD CONSTRAINT "slack_posts_posted_by_agent_fk" FOREIGN KEY ("org_id","posted_by_agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_reply_claims" ADD CONSTRAINT "slack_reply_claims_post_fk" FOREIGN KEY ("org_id","post_id") REFERENCES "public"."slack_posts"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_revoked_identities" ADD CONSTRAINT "slack_revoked_identities_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_user_bindings" ADD CONSTRAINT "slack_user_bindings_user_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."users"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "update_upload_tickets" ADD CONSTRAINT "update_upload_tickets_agent_fk" FOREIGN KEY ("org_id","agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "update_upload_tickets" ADD CONSTRAINT "update_upload_tickets_user_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."users"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "update_upload_tickets" ADD CONSTRAINT "update_upload_tickets_source_fk" FOREIGN KEY ("org_id","source_token_id") REFERENCES "public"."agent_tokens"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "update_upload_tickets" ADD CONSTRAINT "update_upload_tickets_item_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."items"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "update_upload_tickets" ADD CONSTRAINT "update_upload_tickets_version_fk" FOREIGN KEY ("org_id","version_id") REFERENCES "public"."versions"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_invited_by_fk" FOREIGN KEY ("org_id","invited_by_user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "version_approvals" ADD CONSTRAINT "version_approvals_item_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."items"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "version_approvals" ADD CONSTRAINT "version_approvals_version_same_item_fk" FOREIGN KEY ("item_id","version_id") REFERENCES "public"."versions"("item_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "version_approvals" ADD CONSTRAINT "version_approvals_reviewer_fk" FOREIGN KEY ("org_id","reviewer_user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "version_approvals" ADD CONSTRAINT "version_approvals_requested_by_user_fk" FOREIGN KEY ("org_id","requested_by_user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "version_approvals" ADD CONSTRAINT "version_approvals_requested_by_agent_fk" FOREIGN KEY ("org_id","requested_by_agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "version_blobs" ADD CONSTRAINT "version_blobs_version_fk" FOREIGN KEY ("org_id","version_id") REFERENCES "public"."versions"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "version_blobs" ADD CONSTRAINT "version_blobs_blob_fk" FOREIGN KEY ("org_id","blob_sha256") REFERENCES "public"."blobs"("org_id","sha256") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "versions" ADD CONSTRAINT "versions_item_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."items"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "versions" ADD CONSTRAINT "versions_parent_same_item_fk" FOREIGN KEY ("item_id","parent_version_id") REFERENCES "public"."versions"("item_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "versions" ADD CONSTRAINT "versions_author_fk" FOREIGN KEY ("org_id","author_user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "versions" ADD CONSTRAINT "versions_actor_agent_fk" FOREIGN KEY ("org_id","actor_agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "viewer_documents" ADD CONSTRAINT "viewer_documents_item_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."items"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "viewer_documents" ADD CONSTRAINT "viewer_documents_version_same_item_fk" FOREIGN KEY ("item_id","version_id") REFERENCES "public"."versions"("item_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "artifact_files_org_blob_idx" ON "artifact_files" USING btree ("org_id","blob_sha256");--> statement-breakpoint
CREATE INDEX "audit_events_org_at_idx" ON "audit_events" USING btree ("org_id","at");--> statement-breakpoint
CREATE INDEX "audit_events_item_idx" ON "audit_events" USING btree ("item_id");--> statement-breakpoint
CREATE INDEX "audit_events_item_at_idx" ON "audit_events" USING btree ("item_id","at","id");--> statement-breakpoint
CREATE INDEX "blob_purges_pending_idx" ON "blob_purges" USING btree ("requested_at") WHERE "blob_purges"."completed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "blob_purges_storage_key_idx" ON "blob_purges" USING btree ("storage_key");--> statement-breakpoint
CREATE INDEX "blob_uploads_storage_key_idx" ON "blob_uploads" USING btree ("storage_key");--> statement-breakpoint
CREATE INDEX "blobs_sha256_idx" ON "blobs" USING btree ("sha256");--> statement-breakpoint
CREATE INDEX "blobs_storage_key_idx" ON "blobs" USING btree ("storage_key");--> statement-breakpoint
CREATE INDEX "cli_device_codes_expires_idx" ON "cli_device_codes" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "collections_org_name_lower_unique" ON "collections" USING btree ("org_id",lower("name"));--> statement-breakpoint
CREATE INDEX "comment_threads_item_created_idx" ON "comment_threads" USING btree ("item_id","created_at","id");--> statement-breakpoint
CREATE INDEX "comments_thread_number_idx" ON "comments" USING btree ("thread_id","number");--> statement-breakpoint
CREATE INDEX "grants_principal_idx" ON "grants" USING btree ("org_id","principal_type","principal_id");--> statement-breakpoint
CREATE INDEX "guest_invites_item_idx" ON "guest_invites" USING btree ("org_id","item_id");--> statement-breakpoint
CREATE INDEX "item_collections_org_collection_idx" ON "item_collections" USING btree ("org_id","collection_id","item_id");--> statement-breakpoint
CREATE INDEX "items_org_owner_idx" ON "items" USING btree ("org_id","owner_user_id");--> statement-breakpoint
CREATE INDEX "items_org_created_idx" ON "items" USING btree ("org_id","created_at","id");--> statement-breakpoint
CREATE INDEX "oauth_auth_codes_expires_at_idx" ON "oauth_auth_codes" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "oauth_used_codes_expires_at_idx" ON "oauth_used_codes" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "oidc_transactions_browser_idx" ON "oidc_transactions" USING btree ("browser_id_hash","created_at");--> statement-breakpoint
CREATE INDEX "oidc_transactions_source_idx" ON "oidc_transactions" USING btree ("source_hash","expires_at");--> statement-breakpoint
CREATE INDEX "oidc_transactions_expires_idx" ON "oidc_transactions" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "pdf_working_copies_live_unique" ON "pdf_working_copies" USING btree ("item_id","provider") WHERE "pdf_working_copies"."end_requested_at" IS NULL;--> statement-breakpoint
CREATE INDEX "pdf_working_copies_external_idx" ON "pdf_working_copies" USING btree ("provider","external_id");--> statement-breakpoint
CREATE INDEX "pdf_working_copies_pending_end_idx" ON "pdf_working_copies" USING btree ("end_requested_at") WHERE "pdf_working_copies"."end_requested_at" IS NOT NULL AND "pdf_working_copies"."ended_at" IS NULL;--> statement-breakpoint
CREATE INDEX "publish_upload_tickets_expiry_idx" ON "publish_upload_tickets" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "renditions_blob_idx" ON "renditions" USING btree ("org_id","blob_sha256");--> statement-breakpoint
CREATE INDEX "slack_comment_messages_post_idx" ON "slack_comment_messages" USING btree ("post_id");--> statement-breakpoint
CREATE INDEX "slack_duplicate_redactions_post_idx" ON "slack_duplicate_redactions" USING btree ("post_id");--> statement-breakpoint
CREATE INDEX "slack_inbound_messages_post_idx" ON "slack_inbound_messages" USING btree ("post_id");--> statement-breakpoint
CREATE INDEX "slack_inbound_queue_due_idx" ON "slack_inbound_queue" USING btree ("org_id","next_attempt_at");--> statement-breakpoint
CREATE INDEX "slack_inbound_queue_team_due_idx" ON "slack_inbound_queue" USING btree ("org_id","slack_team_id","next_attempt_at");--> statement-breakpoint
CREATE INDEX "slack_inbound_queue_item_idx" ON "slack_inbound_queue" USING btree ("org_id","item_id");--> statement-breakpoint
CREATE INDEX "slack_posts_item_idx" ON "slack_posts" USING btree ("item_id");--> statement-breakpoint
CREATE INDEX "slack_posts_org_channel_ts_idx" ON "slack_posts" USING btree ("org_id","channel_id","message_ts");--> statement-breakpoint
CREATE INDEX "slack_reply_claims_post_idx" ON "slack_reply_claims" USING btree ("post_id");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_user_bindings_active_slack_unique" ON "slack_user_bindings" USING btree ("org_id","slack_team_id","slack_user_id") WHERE "slack_user_bindings"."slack_user_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "update_upload_tickets_expiry_idx" ON "update_upload_tickets" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "users_org_oidc_subject_unique" ON "users" USING btree ("org_id","oidc_issuer","oidc_sub") WHERE "users"."oidc_issuer" IS NOT NULL AND "users"."oidc_sub" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "version_annotation_states_unique" ON "version_annotation_states" USING btree ("version_id","source");--> statement-breakpoint
CREATE INDEX "version_approvals_item_version_idx" ON "version_approvals" USING btree ("item_id","version_id");--> statement-breakpoint
CREATE INDEX "version_blobs_blob_idx" ON "version_blobs" USING btree ("org_id","blob_sha256");--> statement-breakpoint
CREATE UNIQUE INDEX "viewer_documents_live_unique" ON "viewer_documents" USING btree ("version_id","provider") WHERE "viewer_documents"."delete_requested_at" IS NULL;--> statement-breakpoint
CREATE INDEX "viewer_documents_item_idx" ON "viewer_documents" USING btree ("item_id");--> statement-breakpoint
CREATE INDEX "viewer_documents_lru_idx" ON "viewer_documents" USING btree ("provider","last_opened_at") WHERE "viewer_documents"."state" = 'ready' AND "viewer_documents"."delete_requested_at" IS NULL;--> statement-breakpoint
CREATE INDEX "viewer_documents_pending_delete_idx" ON "viewer_documents" USING btree ("delete_requested_at") WHERE "viewer_documents"."delete_requested_at" IS NOT NULL AND "viewer_documents"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "viewer_unknown_documents_present_idx" ON "viewer_unknown_documents" USING btree ("provider") WHERE "viewer_unknown_documents"."gone_at" IS NULL;
--> statement-breakpoint
-- Hand-written: database-level immutability guarantees that drizzle-kit cannot express.
--   versions, version_blobs: no UPDATE (rows may be deleted only for referential clean-up on item deletion).
--   audit_events: append-only; no UPDATE, DELETE or TRUNCATE.
CREATE FUNCTION "ah_forbid_mutation"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'artifact-hub: % on % is not allowed (rows are immutable)', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "versions_no_update"
  BEFORE UPDATE ON "versions"
  FOR EACH ROW EXECUTE FUNCTION "ah_forbid_mutation"();
--> statement-breakpoint
CREATE TRIGGER "version_blobs_no_update"
  BEFORE UPDATE ON "version_blobs"
  FOR EACH ROW EXECUTE FUNCTION "ah_forbid_mutation"();
--> statement-breakpoint
CREATE TRIGGER "audit_events_no_update_delete"
  BEFORE UPDATE OR DELETE ON "audit_events"
  FOR EACH ROW EXECUTE FUNCTION "ah_forbid_mutation"();
--> statement-breakpoint
CREATE TRIGGER "audit_events_no_truncate"
  BEFORE TRUNCATE ON "audit_events"
  FOR EACH STATEMENT EXECUTE FUNCTION "ah_forbid_mutation"();
--> statement-breakpoint
-- Hand-written: delete recorded annotation states when an item is tombstoned.
CREATE FUNCTION "version_annotation_states_delete_for_item"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM "version_annotation_states" s USING "versions" v
  WHERE v.org_id = s.org_id AND v.id = s.version_id AND v.item_id = NEW.id;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "items_delete_annotation_states"
  AFTER UPDATE OF "deleted_at" ON "items"
  FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
  EXECUTE FUNCTION "version_annotation_states_delete_for_item"();
--> statement-breakpoint
-- Hand-written: full-text search index on live item titles.
CREATE INDEX "items_title_fts_idx" ON "items" USING gin (to_tsvector('english', "title")) WHERE "deleted_at" IS NULL;
--> statement-breakpoint
-- Hand-written: keep items.approval_revision monotonic on every version_approvals write.
CREATE FUNCTION "items_bump_approval_revision"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE "items" SET "approval_revision" = "approval_revision" + 1
    WHERE "org_id" = OLD."org_id" AND "id" = OLD."item_id";
  ELSE
    UPDATE "items" SET "approval_revision" = "approval_revision" + 1
    WHERE "org_id" = NEW."org_id" AND "id" = NEW."item_id";
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "version_approvals_bump_revision"
  AFTER INSERT OR UPDATE OR DELETE ON "version_approvals"
  FOR EACH ROW
  EXECUTE FUNCTION "items_bump_approval_revision"();
