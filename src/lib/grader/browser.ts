/**
 * Opens the website in a real browser (Chromium via playwright-core), as a
 * visitor on a phone would: home page first, then a few inner pages one
 * after another in the same tab (warm cache, like clicking through).
 *
 * Measures per page: time to first byte, full load, main content (LCP),
 * layout shift (CLS), blocking time (long tasks), bytes downloaded, words
 * visible after scripts run, uncaught script errors, and this site's own
 * files (pictures, scripts, styles) that failed to load.
 *
 * Security (blueprint 14 §10): the browser has no network of its own.
 *   - All traffic goes through net/egress-proxy.ts, which checks every
 *     address (public only, ports 80/443) and pins the connection.
 *   - The browser's own DNS is disabled (host-resolver-rules), loopback is
 *     not exempt from the proxy, WebRTC may not use non-proxied UDP.
 *   - Service workers, downloads and permission prompts are off.
 *   - Only this site's pages are opened in the main tab; if the page sends
 *     the tab to another site, measuring that page stops.
 * A failure here never fails the scan: the browser checks show as not measured.
 *
 * Used by: grader/crawler.ts (option `browser`), service/scan-service.ts.
 */
import { EgressProxy, type EgressOptions } from "../net/egress-proxy";
import type { BrowserPageMetrics, BrowserRun } from "./types";

export interface BrowserProbeOptions {
  executablePath?: string;
  egress?: EgressOptions;
  /** Per page. */
  pageTimeoutMs?: number;
  /** Whole run. */
  totalTimeoutMs?: number;
  /** Extra time after "load" for late content and layout shifts. */
  settleMs?: number;
}

/** What the crawler needs from a browser probe (lets tests swap it). */
export interface BrowserRunner {
  run(homeUrl: string, innerUrls: string[]): Promise<BrowserRun>;
}

const MAX_INNER = 4;

/** Hardening flags shared with grader/lighthouse.ts. */
export const BROWSER_ARGS = [
  // DNS only through the proxy: any lookup the browser tries itself fails.
  "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--disable-quic",
  "--dns-prefetch-disable",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-domain-reliability",
  "--disable-sync",
  "--no-pings",
  "--no-first-run",
  "--disable-features=DnsOverHttps,MediaRouter,OptimizationHints,Translate",
];

/** Runs in every page before its own scripts: collects LCP, CLS and long tasks. */
const OBSERVE = `(() => {
  const m = (window.__hn = { lcp: 0, cls: 0, tbt: 0 });
  const watch = (type, fn) => { try { new PerformanceObserver((l) => l.getEntries().forEach(fn)).observe({ type, buffered: true }); } catch {} };
  watch("largest-contentful-paint", (e) => { m.lcp = e.renderTime || e.loadTime || e.startTime; });
  watch("layout-shift", (e) => { if (!e.hadRecentInput) m.cls += e.value; });
  watch("longtask", (e) => { m.tbt += Math.max(0, e.duration - 50); });
})();`;

const sameSite = (u: string, host: string) => {
  try {
    const h = new URL(u).hostname.toLowerCase().replace(/^www\./, "");
    const base = host.toLowerCase().replace(/^www\./, "");
    return h === base || h.endsWith(`.${base}`);
  } catch {
    return false;
  }
};

const short = (s: string, n = 200) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export class BrowserProbe implements BrowserRunner {
  constructor(private readonly o: BrowserProbeOptions = {}) {}

  /**
   * Start Chromium once, with the same sandbox setting as a real run, and
   * open a blank page. No network. Used by the worker at start-up, so a
   * server where the browser can't run is noticed at once, not scan by scan.
   */
  async selfTest(): Promise<{ ok: true; engine: string } | { ok: false; error: string }> {
    let browser: import("playwright-core").Browser | null = null;
    try {
      const { chromium } = await import("playwright-core");
      browser = await chromium.launch({ executablePath: this.o.executablePath || undefined, headless: true, chromiumSandbox: process.getuid?.() !== 0, args: BROWSER_ARGS, timeout: 30_000 });
      await (await browser.newPage()).goto("about:blank");
      return { ok: true, engine: `chromium ${browser.version()}` };
    } catch (e) {
      return { ok: false, error: String((e as Error).message ?? e).split("\n").slice(0, 4).join(" ") };
    } finally {
      await browser?.close().catch(() => undefined);
    }
  }

  async run(homeUrl: string, innerUrls: string[]): Promise<BrowserRun> {
    const out: BrowserRun = { engine: "chromium", pages: [], blocked: [], budgetHit: false, error: null };
    const proxy = new EgressProxy(this.o.egress);
    let browser: import("playwright-core").Browser | null = null;
    let timer: NodeJS.Timeout | undefined;
    try {
      const server = await proxy.start();
      const { chromium } = await import("playwright-core");
      browser = await chromium.launch({
        executablePath: this.o.executablePath || undefined,
        headless: true,
        // Playwright turns Chromium's sandbox off unless asked. These are strangers' websites,
        // so keep it on; only root can't use it (Chromium refuses), as in some dev containers.
        chromiumSandbox: process.getuid?.() !== 0,
        args: BROWSER_ARGS,
        proxy: { server, bypass: "<-loopback>", username: proxy.username, password: proxy.password },
      });
      out.engine = `chromium ${browser.version()}`;
      const work = this.visit(browser, homeUrl, innerUrls, out);
      const limit = new Promise<void>((_, reject) => {
        timer = setTimeout(() => reject(new Error("The browser test took too long.")), this.o.totalTimeoutMs ?? 90_000);
      });
      await Promise.race([work, limit]);
    } catch (e) {
      out.error = short((e as Error).message.split("\n")[0] || "The browser test failed.");
    } finally {
      clearTimeout(timer);
      await browser?.close().catch(() => undefined);
      await proxy.stop();
      out.blocked = proxy.stats.blocked;
      out.budgetHit = proxy.stats.budgetHit;
    }
    return out;
  }

  private async visit(browser: import("playwright-core").Browser, homeUrl: string, innerUrls: string[], out: BrowserRun): Promise<void> {
    const host = new URL(homeUrl).hostname;
    const context = await browser.newContext({
      viewport: { width: 412, height: 823 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      locale: "en-ZA",
      serviceWorkers: "block",
      acceptDownloads: false,
      permissions: [],
      userAgent:
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36 HiveNestAnalyzer/2.0",
    });
    await context.addInitScript(OBSERVE);
    const page = await context.newPage();
    page.setDefaultTimeout(this.o.pageTimeoutMs ?? 20_000);

    let current: BrowserPageMetrics | null = null;
    let leftSite = false;
    page.on("pageerror", (e) => {
      if (current && current.jsErrors.length < 5) current.jsErrors.push(short(e.message || String(e)));
    });
    page.on("response", (r) => {
      const req = r.request();
      if (!current || req.isNavigationRequest() || r.status() < 400 || !sameSite(r.url(), host)) return;
      if (current.failedFiles.length < 20) current.failedFiles.push({ url: short(r.url(), 300), status: r.status() });
    });
    page.on("framenavigated", (f) => {
      if (f === page.mainFrame() && /^https?:/.test(f.url()) && !sameSite(f.url(), host)) leftSite = true;
    });

    const urls = [homeUrl, ...innerUrls.filter((u) => sameSite(u, host)).slice(0, MAX_INNER)];
    for (const [i, url] of urls.entries()) {
      current = {
        url, status: null, warm: i > 0, ttfbMs: null, loadMs: null, lcpMs: null, cls: null, tbtMs: null,
        transferBytes: null, renderedWords: 0, jsErrors: [], failedFiles: [], error: null,
      };
      out.pages.push(current);
      leftSite = false;
      try {
        const resp = await page.goto(url, { waitUntil: "load" });
        current.status = resp?.status() ?? null;
        await page.waitForTimeout(this.o.settleMs ?? 1500);
        if (leftSite) {
          current.error = "The page sent the browser to another website, so we stopped measuring it.";
          await page.goto("about:blank").catch(() => undefined);
          continue;
        }
        const m = await page.evaluate(() => {
          const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
          const res = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
          const hn = (window as unknown as { __hn?: { lcp: number; cls: number; tbt: number } }).__hn;
          const text = document.body ? document.body.innerText : "";
          return {
            ttfb: nav ? nav.responseStart : null,
            load: nav && nav.loadEventEnd > 0 ? nav.loadEventEnd : null,
            bytes: (nav ? nav.transferSize : 0) + res.reduce((s, r) => s + (r.transferSize || 0), 0),
            lcp: hn && hn.lcp > 0 ? hn.lcp : null,
            cls: hn ? hn.cls : null,
            tbt: hn ? hn.tbt : null,
            words: text.split(/\s+/).filter(Boolean).length,
          };
        });
        const r = (n: number | null) => (n === null ? null : Math.round(n));
        Object.assign(current, {
          ttfbMs: r(m.ttfb), loadMs: r(m.load), lcpMs: r(m.lcp), tbtMs: r(m.tbt),
          cls: m.cls === null ? null : Math.round(m.cls * 1000) / 1000, transferBytes: m.bytes, renderedWords: m.words,
        });
      } catch (e) {
        current.error = short((e as Error).message.split("\n")[0] || "The page did not open.");
      }
    }
    current = null;
    await context.close();
  }
}
