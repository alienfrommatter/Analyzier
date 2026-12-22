/**
 * Website Watch: re-checks a client's pages on a schedule and raises an
 * alert when something changes.
 *   down / recovered   home page cannot be opened (or works again)
 *   page_error         a page that worked now shows an error
 *   tampered           spam words, hidden links or miner/odd-domain code appear
 *   new_code           a script/iframe from a new website was added
 *   changed            title changed or >30% of the words changed
 *   slow               home page now >1.5 s and >3x slower to respond
 *   certificate        padlock certificate runs out within 14 days
 * The baseline then accepts the new state, so each change alerts once.
 *
 * Watch is RECOMMENDED to clients, never switched on for them.
 * Called by: app/api/cron/watch (runDue), api/portal-api.ts (configure).
 * Security: fetches go through the guarded fetcher (public addresses only).
 */
import type { Problem } from "../grader/check";
import { parsePage } from "../grader/page-parser";
import type { FetchResult } from "../grader/types";
import { safeFetch, tlsProbe } from "../net/http";
import type { Frequency, Plan, PlanService } from "./plans";
import type { Account, GraderStore, Site } from "./store";
import type { Report } from "../grader/types";

export const INTERVALS: Record<Frequency, number> = { hourly: 3600, daily: 86400, weekly: 604800 };
const ERROR_RETRY_SECONDS = 900;
const SUSPICIOUS = /(coinhive|cryptoloot|jsecoin|\.tk$|\.top$|\.xyz$)/i;

export interface WatchEventOut {
  /** The stored alert's id (stable: used to drop duplicate notifications). */
  id?: number;
  kind: string;
  severity: Problem;
  message: string;
  url: string | null;
  details: Record<string, unknown>;
}

export type Notifier = (site: Site, event: WatchEventOut) => Promise<void> | void;

interface Fingerprint {
  status: number;
  title: string;
  words: number;
  ttfb: number | null;
  scripts: string[];
  iframes: string[];
  spam: string[];
  hidden_links: number;
}

interface Baseline {
  pages: Record<string, Fingerprint>;
  down: boolean;
  cert_alerted: boolean;
}

export interface WatchDeps {
  fetcher?: (url: string) => Promise<FetchResult>;
  notifier?: Notifier | null;
  certDays?: (host: string) => Promise<number | null>;
}

const diff = (a: string[], b: string[]) => a.filter((x) => !b.includes(x));

export class WatchService {
  private readonly fetcher: (url: string) => Promise<FetchResult>;
  private readonly notifier: Notifier | null;
  private readonly certDays: (host: string) => Promise<number | null>;

  constructor(private readonly store: GraderStore, private readonly plans: PlanService, deps: WatchDeps = {}) {
    this.fetcher = deps.fetcher ?? ((u) => safeFetch(u, 15_000));
    this.notifier = deps.notifier ?? null;
    this.certDays = deps.certDays ?? (async (host) => (await tlsProbe(host)).daysLeft);
  }

  /** Switch watch on or off. Returns an error message when the plan does not allow the frequency. */
  async configure(account: Account, site: Site, on: boolean, frequency: string = "weekly"): Promise<string | null> {
    if (!on) {
      await this.store.saveWatch(site.id, { enabled: false });
      return null;
    }
    const allowed = this.plans.watchFrequencies(this.plans.plan(account));
    if (!allowed.includes(frequency as Frequency)) {
      return `Your package allows: ${allowed.join(", ")}. Upgrade for hourly or daily watching.`;
    }
    await this.store.saveWatch(site.id, { enabled: true, frequency, nextRunAt: new Date() });
    return null;
  }

  /** Runs every watch that is due. Returns the number of sites checked. */
  async runDue(limit = 50): Promise<number> {
    const due = await this.store.dueWatches(new Date(), limit);
    for (const siteId of due) {
      try {
        await this.check(siteId);
      } catch {
        // One broken site must not stop the others; try again next round.
        await this.store.saveWatch(siteId, { nextRunAt: new Date(Date.now() + ERROR_RETRY_SECONDS * 1000), lastStatus: "error" });
      }
    }
    return due.length;
  }

  /** Checks one site now; returns the alerts it raised. */
  async check(siteId: number): Promise<WatchEventOut[]> {
    const site = await this.store.siteById(siteId);
    const watch = await this.store.watch(siteId);
    if (!site || !watch) return [];
    const account = await this.store.accountById(site.accountId);
    const plan: Plan = account ? this.plans.plan(account) : "free";
    // A paid plan may have been downgraded since watch was switched on.
    const frequency = (this.plans.watchFrequencies(plan) as string[]).includes(watch.frequency) ? (watch.frequency as Frequency) : "weekly";

    const base: Baseline = { pages: {}, down: false, cert_alerted: false, ...((watch.baseline as Partial<Baseline> | null) ?? {}) };
    const urls = await this.pagesToWatch(site, plan, base);
    const events: WatchEventOut[] = [];
    const seen: Record<string, Fingerprint> = {};

    for (const [i, url] of urls.entries()) {
      const f = await this.fetcher(url);
      const p = parsePage(f);
      const fp: Fingerprint = {
        status: p.status, title: p.title, words: p.wordCount, ttfb: p.ttfbMs,
        scripts: p.scriptHosts, iframes: p.iframeHosts, spam: p.spamHits, hidden_links: p.hiddenLinks,
      };
      const old = base.pages[url] ?? null;
      // On an error keep the last good content and only record the status, so
      // recovery is not mistaken for "content changed" and each error alerts once.
      seen[url] = fp.status !== 200 && old ? { ...old, status: fp.status, ttfb: fp.ttfb } : fp;
      const isHome = i === 0;

      if (isHome) {
        const down = fp.status === 0 || fp.status >= 500;
        if (down && !base.down) {
          events.push(await this.event(site, "down", "critical", "Your website is down. Visitors cannot open it right now.", url, { status: fp.status, error: f.error }));
        } else if (!down && base.down) {
          events.push(await this.event(site, "recovered", "low", "Good news: your website is working again.", url));
        }
        base.down = down;
        if (down) break; // nothing else can be checked while the site is down
      } else if (old && old.status === 200 && (fp.status >= 400 || fp.status === 0)) {
        events.push(await this.event(site, "page_error", "high", "A page that used to work is now showing an error.", url, { status: fp.status }));
      }

      if (fp.status !== 200) continue;

      const newSpam = diff(fp.spam, old?.spam ?? []);
      const suspicious = [...fp.scripts, ...fp.iframes].filter((h) => SUSPICIOUS.test(h));
      const newSuspicious = diff(suspicious, [...(old?.scripts ?? []), ...(old?.iframes ?? [])]);
      if (newSpam.length || (fp.hidden_links > 3 && (old?.hidden_links ?? 0) <= 3) || newSuspicious.length) {
        events.push(
          await this.event(site, "tampered", "critical",
            "This page may have been hacked: we found content or code on it that should not be there. Please check it now.",
            url, { spam_words: newSpam, hidden_links: fp.hidden_links, suspicious_sites: suspicious }),
        );
      } else if (old) {
        const newHosts = diff([...fp.scripts, ...fp.iframes], [...old.scripts, ...old.iframes]);
        if (newHosts.length) {
          events.push(
            await this.event(site, "new_code", "medium",
              "New code from another website was added to this page. If you or your developer did not add it, check it.",
              url, { new_sources: newHosts }),
          );
        }
        const wordShift = old.words > 0 ? Math.abs(fp.words - old.words) / old.words : 0;
        if (old.title !== fp.title || wordShift > 0.3) {
          events.push(
            await this.event(site, "changed", "medium", "The content of this page changed. If you did not change it, please check it.", url, {
              title_before: old.title, title_now: fp.title, words_before: old.words, words_now: fp.words,
            }),
          );
        }
        if (isHome && old.ttfb && fp.ttfb && fp.ttfb > 1500 && fp.ttfb > 3 * old.ttfb) {
          events.push(await this.event(site, "slow", "medium", "Your website has become much slower to respond.", url, { before_ms: old.ttfb, now_ms: fp.ttfb }));
        }
      }
    }

    if (!base.down && site.url.toLowerCase().startsWith("https://")) {
      const days = await this.certDays(site.host);
      if (days !== null && days <= 14 && !base.cert_alerted) {
        events.push(
          await this.event(site, "certificate", days <= 3 ? "critical" : "high",
            `Your website's security certificate (the padlock) runs out in ${days} days. Renew it or visitors will see a warning.`,
            site.url, { days_left: days }),
        );
        base.cert_alerted = true;
      } else if (days !== null && days > 14) {
        base.cert_alerted = false;
      }
    }

    // Accept the new state so each change is reported once.
    base.pages = { ...base.pages, ...seen };
    const problem = events.some((e) => e.kind !== "recovered");
    await this.store.saveWatch(siteId, {
      baseline: base,
      lastRunAt: new Date(),
      lastStatus: problem || base.down ? "problem" : "ok",
      nextRunAt: new Date(Date.now() + INTERVALS[frequency] * 1000),
    });
    return events;
  }

  /** Home page first, then pages from the last full check, up to the plan limit. */
  private async pagesToWatch(site: Site, plan: Plan, base: Baseline): Promise<string[]> {
    const urls = [site.url];
    const last = await this.store.latestScan(site.id);
    for (const p of (last?.report as Report | null)?.pages_checked ?? []) {
      if (p.status === 200) urls.push(p.url);
    }
    urls.push(...Object.keys(base.pages));
    const unique = new Map<string, string>();
    for (const u of urls) if (!unique.has(u.replace(/\/+$/, ""))) unique.set(u.replace(/\/+$/, ""), u);
    return [...unique.values()].slice(0, this.plans.watchPages(plan));
  }

  private async event(site: Site, kind: string, severity: Problem, message: string, url: string | null = null, details: Record<string, unknown> = {}): Promise<WatchEventOut> {
    const id = await this.store.addEvent(site.id, kind, severity, message, url, details);
    const e = { id, kind, severity, message, url, details };
    if (this.notifier) {
      try {
        await this.notifier(site, e);
      } catch {
        // The alert is already stored; a failed notification must not lose it.
      }
    }
    return e;
  }
}
