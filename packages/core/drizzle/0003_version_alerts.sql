CREATE TABLE "version_alert_mutes" (
	"org_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"reviewer_user_id" uuid NOT NULL,
	CONSTRAINT "version_alert_mutes_pk" PRIMARY KEY("item_id","reviewer_user_id")
);
--> statement-breakpoint
CREATE TABLE "version_alerts" (
	"org_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"reviewer_user_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"approved_version_id" uuid NOT NULL,
	CONSTRAINT "version_alerts_pk" PRIMARY KEY("reviewer_user_id","version_id")
);
--> statement-breakpoint
ALTER TABLE "version_alert_mutes" ADD CONSTRAINT "version_alert_mutes_item_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."items"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "version_alert_mutes" ADD CONSTRAINT "version_alert_mutes_reviewer_fk" FOREIGN KEY ("org_id","reviewer_user_id") REFERENCES "public"."users"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "version_alerts" ADD CONSTRAINT "version_alerts_item_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."items"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "version_alerts" ADD CONSTRAINT "version_alerts_version_fk" FOREIGN KEY ("item_id","version_id") REFERENCES "public"."versions"("item_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "version_alerts" ADD CONSTRAINT "version_alerts_approved_version_fk" FOREIGN KEY ("item_id","approved_version_id") REFERENCES "public"."versions"("item_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "version_alerts" ADD CONSTRAINT "version_alerts_approval_fk" FOREIGN KEY ("approved_version_id","reviewer_user_id") REFERENCES "public"."version_approvals"("version_id","reviewer_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "version_alerts_item_reviewer_idx" ON "version_alerts" USING btree ("item_id","reviewer_user_id");--> statement-breakpoint
-- Older servers can still record decisions during an application rollback.
-- A decision handles its own version. Only withdrawing an approval invalidates
-- alerts citing it. Reconfirming for guest access keeps later alerts intact.
CREATE FUNCTION retire_decided_version_alerts() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IN ('approved', 'changes_requested') THEN
    DELETE FROM version_alerts
    WHERE reviewer_user_id = NEW.reviewer_user_id AND version_id = NEW.version_id;
  END IF;
  IF OLD.status = 'approved' AND NEW.status <> 'approved' THEN
    DELETE FROM version_alerts
    WHERE item_id = NEW.item_id AND reviewer_user_id = NEW.reviewer_user_id
      AND approved_version_id = NEW.version_id;
  END IF;
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER retire_alerts_on_approval_decision AFTER INSERT OR UPDATE OF status ON version_approvals
FOR EACH ROW EXECUTE FUNCTION retire_decided_version_alerts();
