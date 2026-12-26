/**
 * Bot-style crawl of a client website: home page first, then menu links,
 * then other internal links (breadth-first), up to the plan's page limit.
 * Also checks robots.txt, sitemap, llms.txt, the 404 page, http->https,
 * HTTP version, Google PageSpeed and (when enabled) a real-browser test.
 *
 * Called by: service/scan-service.ts.
 * Security: the start address is checked with assertSafeUrl (DNS included)
 * and every fetch goes through net/http.ts safeFetch. Only internal links
 * are followed; admin, login, cart and checkout pages are skipped.
 */
import { absolute, hostOf, parsePage } from "./page-parser";
import type { BrowserRunner } from "./browser";
import type { LighthouseRunner } from "./lighthouse";
import { PageSpeedClient } from "./pagespeed";
import type { FetchResult, PageFacts, SiteData } from "./types";
import { assertSafeUrl, normaliseUrl, SsrfBlockedError } from "../net/ssrf";
import { safeFetch, tlsProbe, type TlsInfo } from "../net/http";
import { randomBytes } from "node:crypto";

export type Fetcher = (url: string) => Promise<FetchResult>;

export interface CrawlerOptions {
  maxPages?: number;
  pagespeed?: PageSpeedClient | null;
  /** Injected in tests; defaults to the guarded network fetch. */
  fetcher?: Fetcher;
  extraLinkChecks?: number;
  /** Up-front address check. Defaults: with DNS for real fetches, without for test fetchers. */
  guard?: (url: string) => Promise<URL> | URL;
  tls?: (host: string) => Promise<TlsInfo>;
  /** Real-browser test (grader/browser.ts), run alongside Google's test. */
  browser?: BrowserRunner | null;
  /** Our own Lighthouse, used only when Google's mobile result is missing (phone, then desktop if time allows). */
  lighthouse?: LighthouseRunner | null;
}

/** Lighthouse (up to ~75 s) only starts if the crawl so far took less than this. */
const LIGHTHOUSE_START_BY_MS = 140_000;
/** The desktop Lighthouse test must finish by this point (the whole check is stopped at 240 s). */
const LIGHTHOUSE_DESKTOP_BY_MS = 225_000;

const SKIP_EXT = /\.(pdf|jpe?g|png|gif|webp|avif|svg|ico|zip|rar|mp4|mp3|mov|avi|docx?|xlsx?|pptx?|css|js|xml|txt|json)$/i;
const SKIP_PATH = /\/(wp-admin|wp-login|cart|checkout|account|login|logout|feed)\b/i;

/** Same page regardless of "www.", trailing slash or #fragment. */
export function pageKey(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname.replace(/\/+$/, "");
    return `${u.hostname.toLowerCase().replace(/^www\./, "")}${path}${u.search}`;
  } catch {
    return url;
  }
}

export class SiteCrawler {
  private readonly maxPages: number;
  private readonly fetcher: Fetcher;
  private readonly guard: (url: string) => Promise<URL> | URL;
  private readonly tls: (host: string) => Promise<TlsInfo>;
  private readonly extraLinkChecks: number;
  private readonly pagespeed: PageSpeedClient | null;
  private readonly browser: BrowserRunner | null;
  private readonly lighthouse: LighthouseRunner | null;

  constructor(opts: CrawlerOptions = {}) {
    this.maxPages = opts.maxPages ?? 5;
    this.pagespeed = opts.pagespeed ?? null;
    this.browser = opts.browser ?? null;
    this.lighthouse = opts.lighthouse ?? null;
    this.fetcher = opts.fetcher ?? ((u) => safeFetch(u));
    this.guard = opts.guard ?? (opts.fetcher ? normaliseUrl : assertSafeUrl);
    this.tls = opts.tls ?? (opts.fetcher ? async () => ({ httpVersion: null, daysLeft: null }) : tlsProbe);
    this.extraLinkChecks = opts.extraLinkChecks ?? 10;
  }

  fetch(url: string): Promise<FetchResult> {
    return this.fetcher(url);
  }

  /** Throws SsrfBlockedError when the address is not a public website. */
  async crawl(input: string): Promise<SiteData> {
    const started = Date.now();
    let safe: URL;
    let unknownName = false;
    try {
      safe = await this.guard(input);
    } catch (e) {
      // A name that does not exist (often a typo) is an unreachable site, not a server fault.
      // Temporary DNS trouble (EAI_AGAIN) is rethrown so the job is retried.
      const code = (e as NodeJS.ErrnoException).code;
      if (e instanceof SsrfBlockedError || !(code === "ENOTFOUND" || code === "ENODATA" || (e as Error).message === "No address found")) throw e;
      safe = normaliseUrl(input);
      unknownName = true;
    }
    const start = safe.toString(); // URL() already gives "https://host/" for an empty path
    let host = safe.hostname.toLowerCase();
    const site: SiteData = {
      url: start, host, reachable: false, https: false, httpRedirectsToHttps: null, pages: [], depth: {},
      brokenLinks: [], robotsTxt: null, sitemap: null, llmsTxt: null, notFoundOk: null, httpVersion: null,
      pagespeed: null, error: null,
    };

    if (unknownName) {
      site.error = "We could not find this website address. Please check the spelling.";
      site.pages.push(parsePage({ url: start, finalUrl: start, status: 0, ttfbMs: null, loadMs: null, headers: {}, body: "", error: site.error }));
      return site;
    }
    const home = await this.fetch(start);
    if (home.status === 0 || home.status >= 500) {
      site.error = home.error || `The website did not respond (status ${home.status}).`;
      site.pages.push(parsePage(home));
      return site;
    }
    const homePage = parsePage(home);
    const finalUrl = homePage.url;
    site.url = finalUrl;
    host = hostOf(finalUrl) || host;
    site.host = host;
    site.reachable = homePage.status === 200;
    site.https = finalUrl.toLowerCase().startsWith("https://");
    site.pages.push(homePage);
    site.depth[pageKey(finalUrl)] = 0;

    // Breadth-first: menu links first, then other internal links.
    const queue: [string, number][] = [];
    const seen = new Set([pageKey(finalUrl)]);
    const foundOn = new Map<string, string>();
    this.enqueue(homePage, 1, queue, seen, foundOn, true);
    while (queue.length && site.pages.length < this.maxPages) {
      const [next, depth] = queue.shift()!;
      const page = parsePage(await this.fetch(next));
      site.pages.push(page);
      site.depth[pageKey(next)] = depth;
      if (page.status >= 400 || page.status === 0) {
        site.brokenLinks.push({ url: next, status: page.status, foundOn: foundOn.get(pageKey(next)) ?? finalUrl });
      } else if (page.isHtml) {
        this.enqueue(page, depth + 1, queue, seen, foundOn, false);
      }
    }
    // Links found but not opened: check a few more for breakage (in parallel).
    await Promise.all(
      queue.slice(0, this.extraLinkChecks).map(async ([u]) => {
        const f = await this.fetch(u);
        if (f.status >= 400) site.brokenLinks.push({ url: u, status: f.status, foundOn: foundOn.get(pageKey(u)) ?? finalUrl });
      }),
    );

    const origin = new URL(finalUrl).origin;
    const innerPages = site.pages.slice(1).filter((p) => p.status === 200 && p.isHtml).map((p) => p.url);
    const [robots, llms, notFound, plain, tls, pagespeed, browser] = await Promise.all([
      this.fetch(`${origin}/robots.txt`),
      this.fetch(`${origin}/llms.txt`),
      this.fetch(`${origin}/hivenest-check-${randomBytes(6).toString("hex")}`),
      site.https ? this.fetch(`http://${new URL(finalUrl).host}/`) : Promise.resolve(null),
      site.https ? this.tls(host) : Promise.resolve({ httpVersion: "1.1", daysLeft: null }),
      this.pagespeed ? this.pagespeed.run(finalUrl) : Promise.resolve(null),
      this.browser
        ? this.browser.run(finalUrl, innerPages).catch((e: Error) => ({ engine: "chromium", pages: [], blocked: [], budgetHit: false, error: e.message.slice(0, 200) }))
        : Promise.resolve(null),
    ]);

    site.robotsTxt = robots.status === 200 ? robots.body.slice(0, 100_000) : [404, 410].includes(robots.status) ? "" : null;
    const sitemaps = [...(site.robotsTxt ?? "").matchAll(/^\s*sitemap:\s*(\S+)/gim)].map((m) => m[1]).slice(0, 2);
    sitemaps.push(`${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`);
    site.sitemap = false;
    for (const sm of [...new Set(sitemaps)]) {
      const r = await this.fetch(sm); // blocked (internal) addresses come back as status 0
      if (r.status === 200 && /<(urlset|sitemapindex)\b/i.test(r.body)) {
        site.sitemap = true;
        break;
      }
    }
    site.llmsTxt = llms.status === 200 && !/<html/i.test(llms.body.slice(0, 500));
    site.notFoundOk = notFound.status === 0 ? null : [404, 410].includes(notFound.status);
    site.httpRedirectsToHttps = !site.https ? false : plain && plain.status !== 0 ? plain.finalUrl.toLowerCase().startsWith("https://") : null;
    site.httpVersion = tls.httpVersion;
    site.pagespeed = pagespeed;
    site.browser = browser;
    // Google's test missing: run Lighthouse ourselves, if the scan still has time (whole scan: 240 s).
    if (this.lighthouse && !pagespeed?.mobile) {
      site.lighthouse =
        Date.now() - started < LIGHTHOUSE_START_BY_MS
          ? await this.lighthouse
              .run(finalUrl, { desktopDeadline: pagespeed?.desktop ? undefined : started + LIGHTHOUSE_DESKTOP_BY_MS })
              .catch((e: Error) => ({ engine: "lighthouse", result: null, blocked: [], error: e.message.slice(0, 200) }))
          : { engine: "lighthouse", result: null, blocked: [], error: "Skipped: not enough time left in this check." };
    }
    return site;
  }

  private enqueue(page: PageFacts, depth: number, queue: [string, number][], seen: Set<string>, foundOn: Map<string, string>, navFirst: boolean) {
    let links = page.links;
    if (navFirst) {
      const nav = new Set(page.navItems);
      links = [...links].sort((a, b) => Number(!nav.has(a.text)) - Number(!nav.has(b.text)));
    }
    for (const l of links) {
      if (!l.internal) continue;
      const u = absolute(page.url, l.href).split("#")[0];
      let parsed: URL;
      try {
        parsed = new URL(u);
      } catch {
        continue;
      }
      if (!/^https?:$/.test(parsed.protocol) || SKIP_EXT.test(parsed.pathname) || SKIP_PATH.test(parsed.pathname)) continue;
      if ((parsed.search.match(/=/g) ?? []).length > 1) continue; // skip filter/search permutations
      const k = pageKey(u);
      if (seen.has(k)) continue;
      seen.add(k);
      foundOn.set(k, page.url);
      queue.push([u, depth]);
    }
  }
}
