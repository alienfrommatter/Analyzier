/**
 * Builds the services once per process from configuration.
 * Used by the route handlers (src/app/api/**) and src/worker.ts.
 * Security: server-only, so database access and secrets never reach a browser bundle.
 */
import "server-only";
import { config } from "../config";
import { getDb } from "../db/client";
import { PgBossQueue } from "../jobs/queue";
import { PortalApi } from "../api/portal-api";
import { PublicApi } from "../api/public-api";
import { ServiceTokenVerifier } from "../auth/service-token";
import { portalNotifier } from "../service/notifier";
import { PlanService } from "../service/plans";
import { defaultCrawlerFactory, ScanService } from "../service/scan-service";
import { GraderStore, type Scan } from "../service/store";
import { WatchService } from "../service/watch-service";

function build() {
  const c = config();
  const db = getDb(c.DATABASE_URL);
  const store = new GraderStore(db);
  const plans = new PlanService(store, {
    freeScanLimit: c.GRADER_FREE_SCAN_LIMIT, freeScanPeriod: c.GRADER_FREE_SCAN_PERIOD, portalPaidPackages: c.GRADER_PORTAL_PAID_PACKAGES,
  });
  const queue = new PgBossQueue(c.DATABASE_URL);
  const scans = new ScanService(store, plans, defaultCrawlerFactory(c.PAGESPEED_API_KEY), queue);
  const watch = new WatchService(store, plans, { notifier: portalNotifier(store, c.CLIENT_PORTAL_WEBHOOK_URL, c.ANALYZER_PORTAL_TOKEN) });
  const waitForScan = async (scanId: number, ms: number): Promise<Scan | null> => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const s = await store.scanById(scanId);
      if (s && !["queued", "running"].includes(s.status)) return s;
      await new Promise((r) => setTimeout(r, 2000));
    }
    return store.scanById(scanId);
  };
  return {
    config: c, db, store, plans, queue, scans, watch,
    portalApi: new PortalApi({ tokens: ServiceTokenVerifier.fromCore(c.CORE_AUTH_URL, c.CORE_ISSUER), store, plans, scans, watch, waitForScan }),
    publicApi: new PublicApi({ store, plans, scans, guestSecret: c.GUEST_HASH_SECRET }),
  };
}

let services: ReturnType<typeof build> | null = null;
export function getServices() {
  return (services ??= build());
}
