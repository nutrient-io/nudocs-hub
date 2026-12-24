CREATE TABLE "template_submissions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"previous_id" uuid,
	"slug" text NOT NULL,
	"version" text NOT NULL,
	"digest" text NOT NULL,
	"files" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"reason" text,
	"reviewer_id" uuid,
	"reviewer_ref" text,
	"review_checks" text[],
	"reviewed_at" timestamp with time zone,
	"publisher_id" uuid,
	"publisher_ref" text,
	"publication_reason" text,
	"published_at" timestamp with time zone,
	CONSTRAINT "template_submissions_owner_id_unique" UNIQUE("org_id","owner_id","id"),
	CONSTRAINT "template_submissions_digest_unique" UNIQUE("org_id","owner_id","digest"),
	CONSTRAINT "template_submissions_previous_unique" UNIQUE("org_id","owner_id","previous_id"),
	CONSTRAINT "template_submissions_state" CHECK (
      "template_submissions"."status" IN ('pending', 'changes-requested', 'rejected', 'approved', 'published')
      AND ("template_submissions"."status" = 'published') = ("template_submissions"."published_at" IS NOT NULL)
      AND ("template_submissions"."status" = 'published') = ("template_submissions"."publisher_id" IS NOT NULL)
      AND ("template_submissions"."status" = 'published') = ("template_submissions"."publisher_ref" IS NOT NULL)
      AND ("template_submissions"."status" = 'published') = ("template_submissions"."publication_reason" IS NOT NULL)
      AND ("template_submissions"."status" = 'pending') = ("template_submissions"."reviewer_id" IS NULL)
      AND ("template_submissions"."status" = 'pending') = ("template_submissions"."reviewer_ref" IS NULL)
      AND ("template_submissions"."status" = 'pending') = ("template_submissions"."review_checks" IS NULL)
      AND ("template_submissions"."status" = 'pending') = ("template_submissions"."reviewed_at" IS NULL)
      AND ("template_submissions"."status" = 'pending') = ("template_submissions"."reason" IS NULL)
      AND "template_submissions"."reviewer_id" IS DISTINCT FROM "template_submissions"."owner_id"
      AND "template_submissions"."publisher_id" IS DISTINCT FROM "template_submissions"."owner_id"
    )
);
--> statement-breakpoint
ALTER TABLE "template_submissions" ADD CONSTRAINT "template_submissions_owner_fk" FOREIGN KEY ("org_id","owner_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "template_submissions" ADD CONSTRAINT "template_submissions_reviewer_fk" FOREIGN KEY ("org_id","reviewer_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "template_submissions" ADD CONSTRAINT "template_submissions_publisher_fk" FOREIGN KEY ("org_id","publisher_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "template_submissions" ADD CONSTRAINT "template_submissions_previous_fk" FOREIGN KEY ("org_id","owner_id","previous_id") REFERENCES "public"."template_submissions"("org_id","owner_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "template_submissions_pending_slug" ON "template_submissions" USING btree ("org_id","owner_id","slug") WHERE "template_submissions"."status" = 'pending';
--> statement-breakpoint
-- As for versions, a review decision must never replace the bytes under review.
CREATE TRIGGER "template_submissions_immutable_candidate"
  BEFORE UPDATE OF "id", "org_id", "owner_id", "previous_id", "slug", "version", "digest", "files", "created_at"
  ON "template_submissions" FOR EACH ROW EXECUTE FUNCTION "ah_forbid_mutation"();
