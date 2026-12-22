CREATE TABLE "grader_finding_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"finding_id" bigint NOT NULL,
	"account_id" bigint NOT NULL,
	"scan_id" bigint NOT NULL,
	"kind" varchar(16) NOT NULL,
	"severity" varchar(16) NOT NULL,
	"rules_version" varchar(16) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "grader_findings" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"account_id" bigint NOT NULL,
	"site_id" bigint NOT NULL,
	"check_id" varchar(64) NOT NULL,
	"area" varchar(32) NOT NULL,
	"label" varchar(191) NOT NULL,
	"severity" varchar(16) NOT NULL,
	"status" varchar(16) DEFAULT 'open' NOT NULL,
	"first_scan_id" bigint NOT NULL,
	"last_seen_scan_id" bigint NOT NULL,
	"resolved_scan_id" bigint,
	"rules_version" varchar(16) NOT NULL,
	"scope_pages" integer DEFAULT 1 NOT NULL,
	"times_seen" integer DEFAULT 1 NOT NULL,
	"times_reopened" integer DEFAULT 0 NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "grader_finding_events" ADD CONSTRAINT "grader_finding_events_finding_id_grader_findings_id_fk" FOREIGN KEY ("finding_id") REFERENCES "public"."grader_findings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "grader_finding_events" ADD CONSTRAINT "grader_finding_events_account_id_grader_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."grader_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "grader_findings" ADD CONSTRAINT "grader_findings_account_id_grader_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."grader_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "grader_findings" ADD CONSTRAINT "grader_findings_site_id_grader_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."grader_sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_gfevents_finding" ON "grader_finding_events" USING btree ("finding_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_gfindings_site_check" ON "grader_findings" USING btree ("site_id","check_id");--> statement-breakpoint
CREATE INDEX "idx_gfindings_status" ON "grader_findings" USING btree ("status","severity","last_seen_at");--> statement-breakpoint
CREATE INDEX "idx_gfindings_account" ON "grader_findings" USING btree ("account_id","last_seen_at");