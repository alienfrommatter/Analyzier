/**
 * Builds the services once per process from configuration.
 * Used by the route handlers (src/app/api/**) and src/worker.ts.
 * Security: server-only, so database access and secrets never reach a browser bundle.
 */
import "server-only";
import { config } from "../config";
import { getDbs } from "../db/client";
import { PgBossQueue } from "../jobs/queue";
import { PortalApi } from "../api/portal-api";
import { PublicApi } from "../api/public-api";
import { StaffApi } from "../api/staff-api";
import { ServiceCallers } from "../auth/callers";
import { CoreServiceKeyVerifier } from "../auth/core-service-key";
import { CoreUserClient } from "../auth/core-user";
import { ServiceTokenVerifier } from "../auth/service-token";
import { CrmTaskClient } from "../service/crm-tasks";
import { AutoCheckFollowUp } from "../service/auto-check";
import { CoreStaffClient } from "../auth/core-staff";
import { allNotifiers, communicationsNotifier, MonitoringReporter } from "../service/hivenest-services";
import { portalNotifier } from "../service/notifier";
import { PlanService } from "../service/plans";
import { defaultCrawlerFactory, ScanService } from "../service/scan-service";
import { GraderStore, type Scan } from "../service/store";
import { WatchService } from "../service/watch-service";

function build() {
  const c = config();
  const dbs = getDbs(c.DATABASE_URL);
  const db = dbs.system;
  // System-scope store for trusted work; forAccount() switches to the tenant pool.
  const store = new GraderStore(dbs.system, { tenantDb: dbs.tenant });
  const queue = new PgBossQueue(c.DATABASE_URL);
  const crawlers = defaultCrawlerFactory(c.PAGESPEED_API_KEY, { enabled: c.ANALYZER_BROWSER, lighthouse: c.ANALYZER_LIGHTHOUSE, executablePath: c.ANALYZER_BROWSER_PATH || undefined });
  // Watch alerts: portal organisations through the portal; signed-in people by email through Communications.
  const link = (url: string) => (url && c.ANALYZER_SERVICE_KEY ? { url, key: c.ANALYZER_SERVICE_KEY } : null);
  const notifier = allNotifiers(
    portalNotifier(store, c.CLIENT_PORTAL_WEBHOOK_URL, c.ANALYZER_PORTAL_TOKEN),
    communicationsNotifier(store, link(c.COMMUNICATIONS_URL), c.ANALYZER_ALERT_TEMPLATE),
  );
  const monitoring = new MonitoringReporter(link(c.MONITORING_URL), c.MONITORING_COMPONENT_KEY);
  /** Services bound to one store: the system store, or an account-scoped one. */
  const scoped = (st: GraderStore) => {
    const plans = new PlanService(st, {
      freeScanLimit: c.GRADER_FREE_SCAN_LIMIT, freeScanPeriod: c.GRADER_FREE_SCAN_PERIOD, portalPaidPackages: c.GRADER_PORTAL_PAID_PACKAGES,
    });
    return { store: st, plans, scans: new ScanService(st, plans, crawlers, queue), watch: new WatchService(st, plans, { notifier }) };
  };
  const { plans, scans, watch } = scoped(store);
  // Service callers: Core service keys (checked by Core); signed tokens only if Core publishes keys.
  const tokens = new ServiceCallers(
    new CoreServiceKeyVerifier(c.CORE_AUTH_URL),
    c.CORE_JWKS_URL ? ServiceTokenVerifier.fromJwks(c.CORE_JWKS_URL, c.CORE_ISSUER ?? null) : null,
  );
  const waitForScan = async (scanId: number, ms: number): Promise<Scan | null> => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const s = await store.scanById(scanId);
      if (s && !["queued", "running"].includes(s.status)) return s;
      await new Promise((r) => setTimeout(r, 2000));
    }
    return store.scanById(scanId);
  };
  const crm = new CrmTaskClient(c.CRM_URL);
  // After an automatic check of an AWEN website: report to the portal, "Fix now" problems to CRM.
  const autoCheck = new AutoCheckFollowUp({
    store,
    portal: { url: c.CLIENT_PORTAL_WEBHOOK_URL, token: c.ANALYZER_PORTAL_TOKEN },
    crm: c.CRM_AUTO_TASKS && crm.enabled && c.ANALYZER_SERVICE_KEY ? { client: crm, serviceKey: c.ANALYZER_SERVICE_KEY } : null,
  });
  return {
    config: c, db, store, plans, queue, scans, watch, monitoring, autoCheck,
    portalApi: new PortalApi({ tokens, store, scoped, waitForScan, crm }),
    staffApi: new StaffApi({ tokens, store, staff: new CoreStaffClient(c.CORE_AUTH_URL, c.ANALYZER_STAFF_ORG_ID, c.ANALYZER_STAFF_PERMISSION) }),
    publicApi: new PublicApi({ store, scoped, guestSecret: c.GUEST_HASH_SECRET, users: new CoreUserClient(c.CORE_AUTH_URL, c.ANALYZER_CORE_SERVICE_CODES) }),
  };
}

let services: ReturnType<typeof build> | null = null;
export function getServices() {
  return (services ??= build());
}
