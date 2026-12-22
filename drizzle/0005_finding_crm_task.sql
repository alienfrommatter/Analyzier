ALTER TABLE "grader_findings" ADD COLUMN "crm_task_id" varchar(64);--> statement-breakpoint
ALTER TABLE "grader_findings" ADD COLUMN "crm_task_state" varchar(16);--> statement-breakpoint
ALTER TABLE "grader_findings" ADD COLUMN "crm_task_at" timestamp with time zone;