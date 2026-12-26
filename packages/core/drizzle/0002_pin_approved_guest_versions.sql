SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "guest_stale_approvals" (
	"org_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"reviewer_user_id" uuid NOT NULL,
	CONSTRAINT "guest_stale_approvals_version_id_reviewer_user_id_pk" PRIMARY KEY("version_id","reviewer_user_id")
);
--> statement-breakpoint
ALTER TABLE "guest_invites" ADD COLUMN "pinned_version_id" uuid;--> statement-breakpoint
ALTER TABLE "guest_invites" ADD COLUMN "paused_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "guest_invites" ADD COLUMN "pinned_title" text;--> statement-breakpoint
ALTER TABLE "guest_stale_approvals" ADD CONSTRAINT "guest_stale_approvals_version_fk" FOREIGN KEY ("org_id","version_id") REFERENCES "public"."versions"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guest_stale_approvals" ADD CONSTRAINT "guest_stale_approvals_review_fk" FOREIGN KEY ("version_id","reviewer_user_id") REFERENCES "public"."version_approvals"("version_id","reviewer_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guest_invites" ADD CONSTRAINT "guest_invites_version_same_item_fk" FOREIGN KEY ("item_id","pinned_version_id") REFERENCES "public"."versions"("item_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guest_invites" ADD CONSTRAINT "guest_invites_pin_complete" CHECK (("guest_invites"."pinned_version_id" IS NULL) = ("guest_invites"."pinned_title" IS NULL));--> statement-breakpoint
-- A re-request overwrites the last decision. Pre-migration timestamps are transaction
-- start times, not lock order. Require a new sign-off for previously contested versions.
-- Keep the original decisions, internal review counts and latest links intact.
INSERT INTO guest_stale_approvals (org_id, version_id, reviewer_user_id)
SELECT a.org_id, a.version_id, a.reviewer_user_id
FROM version_approvals a
WHERE a.status = 'approved' AND (
  EXISTS (SELECT 1 FROM version_approvals r WHERE r.version_id = a.version_id AND r.status = 'changes_requested')
  OR EXISTS (SELECT 1 FROM audit_events e WHERE e.item_id = a.item_id AND e.version_id = a.version_id
             AND e.action = 'approval.decide' AND e.outcome = 'allowed' AND e.detail->>'decision' = 'changes_requested')
);--> statement-breakpoint
-- Old and new application servers serialize all decisions and guest writes on
-- the item row. Use that order instead of comparing timestamps. The marker
-- survives reopening/cancellation and is independent of invitation lifetimes.
CREATE FUNCTION pause_reviewed_guest_links() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  affected_version uuid := COALESCE(NEW.version_id, OLD.version_id);
BEGIN
  IF NEW.status = 'approved' THEN
    DELETE FROM guest_stale_approvals
    WHERE version_id = affected_version AND reviewer_user_id = NEW.reviewer_user_id;
  ELSIF NEW.status = 'changes_requested' OR OLD.status = 'approved' THEN
    INSERT INTO guest_stale_approvals (org_id, version_id, reviewer_user_id)
    SELECT org_id, version_id, reviewer_user_id FROM version_approvals
    WHERE version_id = affected_version AND status = 'approved'
    ON CONFLICT DO NOTHING;

    UPDATE guest_invites SET paused_at = clock_timestamp()
    WHERE org_id = COALESCE(NEW.org_id, OLD.org_id) AND item_id = COALESCE(NEW.item_id, OLD.item_id)
      AND pinned_version_id = affected_version AND paused_at IS NULL
      AND revoked_at IS NULL AND expires_at > now();
  END IF;
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER pause_guest_on_approval_change AFTER INSERT OR UPDATE OF status OR DELETE ON version_approvals
FOR EACH ROW EXECUTE FUNCTION pause_reviewed_guest_links();
