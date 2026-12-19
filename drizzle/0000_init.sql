CREATE TABLE "grader_accounts" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"external_ref" varchar(191) NOT NULL,
	"kind" varchar(16) DEFAULT 'individual' NOT NULL,
	"source" varchar(32) DEFAULT 'standalone' NOT NULL,
	"display_name" varchar(191),
	"plan" varchar(16) DEFAULT 'free' NOT NULL,
	"plan_source" varchar(32) DEFAULT 'analyzer' NOT NULL,
	"portal_package" varchar(64),
	"plan_expires_at" timestamp with time zone,
	"widget_activated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "grader_accounts_external_ref_unique" UNIQUE("external_ref")
);
--> statement-breakpoint
CREATE TABLE "grader_audit_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"account_id" bigint,
	"actor" varchar(96) NOT NULL,
	"action" varchar(48) NOT NULL,
	"target" varchar(191),
	"before" jsonb,
	"after" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "grader_rate_limits" (
	"bucket" varchar(191) NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"hits" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "grader_rate_limits_bucket_window_start_pk" PRIMARY KEY("bucket","window_start")
);
--> statement-breakpoint
CREATE TABLE "grader_scans" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"site_id" bigint NOT NULL,
	"account_id" bigint NOT NULL,
	"scan_trigger" varchar(16) NOT NULL,
	"counts_toward_limit" boolean DEFAULT true NOT NULL,
	"plan_at_scan" varchar(16) NOT NULL,
	"status" varchar(16) NOT NULL,
	"requested_url" varchar(2048),
	"requested_by" varchar(64),
	"rules_version" varchar(16),
	"public_token" uuid DEFAULT gen_random_uuid() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"points" integer,
	"grade" varchar(4),
	"report" jsonb,
	"error" varchar(500),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "grader_scans_public_token_unique" UNIQUE("public_token")
);
--> statement-breakpoint
CREATE TABLE "grader_sites" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"account_id" bigint NOT NULL,
	"url" varchar(2048) NOT NULL,
	"host" varchar(255) NOT NULL,
	"created_via" varchar(32) DEFAULT 'manual' NOT NULL,
	"external_site_ref" varchar(191),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "grader_watch_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"site_id" bigint NOT NULL,
	"kind" varchar(24) NOT NULL,
	"severity" varchar(16) NOT NULL,
	"url" varchar(2048),
	"message" varchar(500) NOT NULL,
	"details" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"acknowledged_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "grader_watch" (
	"site_id" bigint PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"frequency" varchar(16) DEFAULT 'daily' NOT NULL,
	"next_run_at" timestamp with time zone,
	"last_run_at" timestamp with time zone,
	"last_status" varchar(16),
	"baseline" jsonb,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "grader_scans" ADD CONSTRAINT "grader_scans_site_id_grader_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."grader_sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "grader_scans" ADD CONSTRAINT "grader_scans_account_id_grader_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."grader_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "grader_sites" ADD CONSTRAINT "grader_sites_account_id_grader_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."grader_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "grader_watch_events" ADD CONSTRAINT "grader_watch_events_site_id_grader_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."grader_sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "grader_watch" ADD CONSTRAINT "grader_watch_site_id_grader_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."grader_sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_gaudit_account" ON "grader_audit_log" USING btree ("account_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_gscans_account" ON "grader_scans" USING btree ("account_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_gscans_site" ON "grader_scans" USING btree ("site_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_gsites_account_host" ON "grader_sites" USING btree ("account_id","host");--> statement-breakpoint
CREATE INDEX "idx_gevents_site" ON "grader_watch_events" USING btree ("site_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_gwatch_due" ON "grader_watch" USING btree ("enabled","next_run_at");