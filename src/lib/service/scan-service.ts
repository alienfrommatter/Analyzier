/**
 * One website check, in two halves (blueprint 14 §7, Stack Standard §1):
 *   request()  web request: allowance, address check, de-duplication,
 *              saves a "queued" scan and puts a job on the queue (fast).
 *   run()      worker job: crawl (+ Google) -> grade -> save report and
 *              update the site's findings history (20-60 s).
 *
 * Triggers and whether they use up the free allowance:
 *   manual      a person pressed "check my website"         counts
 *   api         another HiveNest service asked for a check   counts
 *   auto_first    first check after a site is built/published  free (a gift)
 *   auto_publish  AWEN published the site again                free (DECISION-008 §2.18)
 * A check on a site we could not open, or a blocked address, never counts.
 *
 * Called by: api/portal-api.ts, api/public-api.ts, src/worker.ts.
 * Security: the address is validated here (no DNS) and again with DNS by
 * the crawler before any request is made (net/ssrf.ts).
 */
import { BrowserProbe } from "../grader/browser";
import { LighthouseProbe } from "../grader/lighthouse";
import { SiteCrawler } from "../grader/crawler";
import { gradeSite, RULES_VERSION } from "../grader/grader";
import { PageSpeedClient } from "../grader/pagespeed";
import type { Report, SiteData } from "../grader/types";
import type { JobQueue } from "../jobs/queue";
import { normaliseUrl, SsrfBlockedError } from "../net/ssrf";
import { FindingsService } from "./findings";
import type { Plan, PlanService } from "./plans";
import type { Account, GraderStore, Scan, ScanStatus, ScanTrigger, Site } from "./store";

/** A finished check of the same site this recent is handed back instead of re-checking. */
export const MIN_GAP_SECONDS = 120;
/** A queued/running check younger than this is joined rather than duplicated. */
export const IN_FLIGHT_SECONDS = 600;
/** Whole-scan budget (blueprint 14 §11.1); the job itself expires at 300 s. */
export const SCAN_TIMEOUT_MS = 240_000;
const COUNTING: ScanTrigger[] = ["manual", "api"];
const IN_FLIGHT: ScanStatus[] = ["queued", "running"];

export type CrawlerFactory = (maxPages: number) => Pick<SiteCrawler, "crawl">;

export function defaultCrawlerFactory(
  pagespeedKey: string,
  browser: { enabled: boolean; lighthouse?: boolean; executablePath?: string } = { enabled: false },
): CrawlerFactory {
  return (pages) =>
    new SiteCrawler({
      maxPages: pages,
      pagespeed: new PageSpeedClient(pagespeedKey),
      extraLinkChecks: pages >= 25 ? 20 : 5,
      browser: browser.enabled ? new BrowserProbe({ executablePath: browser.executablePath }) : null,
      lighthouse: browser.enabled && browser.lighthouse !== false ? new LighthouseProbe({ executablePath: browser.executablePath }) : null,
    });
}

export const MSG = {
  badAddress: "Please enter your website address, for example www.yourbusiness.co.za",
  blocked: "We cannot check that address. Please enter a public website address, for example www.yourbusiness.co.za",
  limit: (n: number) => `You have used all ${n} free website checks. Upgrade for unlimited checks and the exact fixes for every page.`,
  timedOut: "The check took too long and was stopped. The website may be very slow. Please try again later.",
  failed: "Something went wrong while checking this website. Please try again.",
};

export type RequestResult =
  | { ok: true; plan: Plan; scan: Scan; site: Site; reused: boolean }
  | { ok: false; plan: Plan; code: "limit_reached" | "bad_address"; error: string };

export interface ScanOptions {
  force?: boolean;
  /** How the site first came to us (stored on the site); defaults to the trigger. */
  via?: string;
  externalSiteRef?: string | null;
  /** Provenance: "user", "guest", "service:awen"... */
  requestedBy?: string;
  /**
   * false: never hand back a recently finished check (still joins one in progress).
   * For a new publish, whose content may have just changed. Default true.
   */
  reuseFinished?: boolean;
}

export class ScanService {
  constructor(
    private readonly store: GraderStore,
    private readonly plans: PlanService,
    private readonly crawlerFactory: CrawlerFactory,
    private readonly queue: JobQueue,
  ) {}

  async request(account: Account, rawUrl: string, trigger: ScanTrigger = "manual", opts: ScanOptions = {}): Promise<RequestResult> {
    const plan = this.plans.plan(account);
    const counts = COUNTING.includes(trigger);

    const input = rawUrl.trim();
    let url: URL;
    try {
      if (!input || input.length > 2048) throw new SsrfBlockedError("empty");
      url = normaliseUrl(input);
    } catch {
      return { ok: false, plan, code: "bad_address", error: input ? MSG.blocked : MSG.badAddress };
    }

    // Same site checked a moment ago, or being checked now: hand that back.
    const known = await this.store.siteByHost(account.id, url.hostname);
    if (known && !opts.force) {
      const newest = await this.store.newestScan(known.id);
      const age = newest ? Date.now() - newest.createdAt.getTime() : Infinity;
      if (newest && IN_FLIGHT.includes(newest.status as ScanStatus) && age < IN_FLIGHT_SECONDS * 1000) {
        return { ok: true, plan, scan: newest, site: known, reused: true };
      }
      const last = opts.reuseFinished === false ? null : await this.store.latestScan(known.id);
      if (last && Date.now() - last.createdAt.getTime() < MIN_GAP_SECONDS * 1000) {
        return { ok: true, plan, scan: last, site: known, reused: true };
      }
    }

    if (counts && !(await this.plans.canScan(account))) {
      return { ok: false, plan, code: "limit_reached", error: MSG.limit(this.plans.freeLimit) };
    }

    const site = known ?? (await this.store.site(account.id, url.toString(), opts.via ?? trigger, opts.externalSiteRef ?? null));
    const scan = await this.store.saveScan({
      siteId: site.id, accountId: account.id, trigger, counts, plan, status: "queued",
      requestedUrl: url.toString(), requestedBy: opts.requestedBy ?? trigger, rulesVersion: RULES_VERSION,
    });
    // Queued only once the scan row is committed, so the worker can always see it.
    await this.store.afterCommit(() => this.queue.enqueueScan(scan.id));
    return { ok: true, plan, scan, site, reused: false };
  }

  /**
   * Worker job. Safe to run twice: a scan that already finished is left alone.
   * Throws only on unexpected errors, so the queue retries those.
   */
  async run(scanId: number): Promise<Scan | null> {
    const scan = await this.store.scanById(scanId);
    if (!scan || !["queued", "running", "failed"].includes(scan.status)) return scan;
    await this.store.updateScan(scanId, { status: "running", startedAt: new Date(), error: null });
    const plan = scan.planAtScan === "paid" ? "paid" : "free";
    const crawler = this.crawlerFactory(this.plans.pagesPerScan(plan));

    let siteData: SiteData;
    try {
      siteData = await withTimeout(crawler.crawl(scan.requestedUrl ?? ""), SCAN_TIMEOUT_MS);
    } catch (e) {
      const status: ScanStatus = e instanceof SsrfBlockedError ? "blocked" : e instanceof TimeoutError ? "timed_out" : "failed";
      const error = status === "blocked" ? MSG.blocked : status === "timed_out" ? MSG.timedOut : MSG.failed;
      await this.store.updateScan(scanId, { status, error, countsTowardLimit: false, finishedAt: new Date() });
      if (status === "failed") throw e; // unexpected: let the queue retry it
      return this.store.scanById(scanId);
    }

    const report: Report = gradeSite(siteData);
    if (siteData.error) report.error = siteData.error;
    // Partial: the site opened but Google's test did not come back (blueprint 14 §7.3).
    const status: ScanStatus = siteData.reachable && !report.google.measured ? "partial" : "done";
    // Report and findings history are saved together (one transaction, this account only).
    await this.store.forAccount(scan.accountId, async (store) => {
      await store.updateScan(scanId, {
        status, report, points: report.points, grade: report.grade, rulesVersion: report.rules_version,
        countsTowardLimit: scan.countsTowardLimit && siteData.reachable, finishedAt: new Date(),
      });
      await new FindingsService(store).record({ ...scan, status }, report);
    });
    return this.store.scanById(scanId);
  }
}

class TimeoutError extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError("timeout")), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}
