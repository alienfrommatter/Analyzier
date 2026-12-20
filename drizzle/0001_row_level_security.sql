-- Row-level security (Stack Standard §3.4): a second wall behind the
-- application's own account checks.
--
-- Every request runs with one of two scopes, set per connection/transaction:
--   app.account_id = <id>   customer-facing API work for ONE account
--   app.scope = 'system'     trusted internal work (worker, Website Watch,
--                            finding which account a request belongs to)
-- With neither set, these tables show nothing (fails closed).
-- FORCE makes the rules apply to the table owner too. Superusers always
-- bypass RLS, so the app must connect as an ordinary (non-superuser) role.

CREATE FUNCTION analyzer_tenant() RETURNS bigint LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('app.account_id', true), '')::bigint $$;
--> statement-breakpoint
CREATE FUNCTION analyzer_is_system() RETURNS boolean LANGUAGE sql STABLE AS
$$ SELECT coalesce(current_setting('app.scope', true), '') = 'system' $$;
--> statement-breakpoint
ALTER TABLE "grader_accounts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "grader_accounts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_or_system" ON "grader_accounts"
  USING (analyzer_is_system() OR "id" = analyzer_tenant())
  WITH CHECK (analyzer_is_system() OR "id" = analyzer_tenant());
--> statement-breakpoint
ALTER TABLE "grader_sites" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "grader_sites" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_or_system" ON "grader_sites"
  USING (analyzer_is_system() OR "account_id" = analyzer_tenant())
  WITH CHECK (analyzer_is_system() OR "account_id" = analyzer_tenant());
--> statement-breakpoint
ALTER TABLE "grader_scans" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "grader_scans" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_or_system" ON "grader_scans"
  USING (analyzer_is_system() OR "account_id" = analyzer_tenant())
  WITH CHECK (analyzer_is_system() OR "account_id" = analyzer_tenant());
--> statement-breakpoint
ALTER TABLE "grader_audit_log" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "grader_audit_log" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_or_system" ON "grader_audit_log"
  USING (analyzer_is_system() OR "account_id" = analyzer_tenant())
  WITH CHECK (analyzer_is_system() OR "account_id" = analyzer_tenant());
--> statement-breakpoint
-- Watch tables are keyed by site: allowed when the site belongs to the account
-- (the sub-select is itself filtered by grader_sites' policy).
ALTER TABLE "grader_watch" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "grader_watch" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_or_system" ON "grader_watch"
  USING (analyzer_is_system() OR "site_id" IN (SELECT "id" FROM "grader_sites" WHERE "account_id" = analyzer_tenant()))
  WITH CHECK (analyzer_is_system() OR "site_id" IN (SELECT "id" FROM "grader_sites" WHERE "account_id" = analyzer_tenant()));
--> statement-breakpoint
ALTER TABLE "grader_watch_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "grader_watch_events" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_or_system" ON "grader_watch_events"
  USING (analyzer_is_system() OR "site_id" IN (SELECT "id" FROM "grader_sites" WHERE "account_id" = analyzer_tenant()))
  WITH CHECK (analyzer_is_system() OR "site_id" IN (SELECT "id" FROM "grader_sites" WHERE "account_id" = analyzer_tenant()));
