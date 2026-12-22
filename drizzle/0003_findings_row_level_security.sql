-- Row-level security for the findings tables, same rules as 0001:
-- one account (app.account_id) or trusted internal work (app.scope = 'system').
ALTER TABLE "grader_findings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "grader_findings" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_or_system" ON "grader_findings"
  USING (analyzer_is_system() OR "account_id" = analyzer_tenant())
  WITH CHECK (analyzer_is_system() OR "account_id" = analyzer_tenant());
--> statement-breakpoint
ALTER TABLE "grader_finding_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "grader_finding_events" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_or_system" ON "grader_finding_events"
  USING (analyzer_is_system() OR "account_id" = analyzer_tenant())
  WITH CHECK (analyzer_is_system() OR "account_id" = analyzer_tenant());
