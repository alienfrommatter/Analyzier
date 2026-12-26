import { describe, expect, it } from "vitest";
import type { BrowserRunner } from "@/lib/grader/browser";
import { SiteCrawler } from "@/lib/grader/crawler";
import { gradeSite } from "@/lib/grader/grader";
import type { LighthouseRunner, LighthouseRunOptions } from "@/lib/grader/lighthouse";
import { normalise, PageSpeedClient } from "@/lib/grader/pagespeed";
import type { BrowserPageMetrics, BrowserRun } from "@/lib/grader/types";
import { fakeWeb, goodSite } from "./helpers";

const page = (url: string, over: Partial<BrowserPageMetrics> = {}): BrowserPageMetrics => ({
  url, status: 200, warm: true, ttfbMs: 80, loadMs: 600, lcpMs: 900, cls: 0.02, tbtMs: 50,
  transferBytes: 400_000, renderedWords: 300, jsErrors: [], failedFiles: [], error: null, ...over,
});

/** A browser stand-in that records what it was asked to open. */
function fakeBrowser(result: (home: string, inner: string[]) => BrowserRun, calls: string[][] = []): BrowserRunner {
  return { run: async (home, inner) => (calls.push([home, ...inner]), result(home, inner)) };
}

const crawl = (browser: BrowserRunner | null) =>
  new SiteCrawler({ maxPages: 5, fetcher: fakeWeb(goodSite()), browser }).crawl("https://example.co.za");

const check = (r: ReturnType<typeof gradeSite>, id: string) => r.checks.find((c) => c.id === id)!;

describe("grading with the real-browser test", () => {
  it("the crawler hands the browser the home page and the inner pages it found", async () => {
    const calls: string[][] = [];
    await crawl(fakeBrowser(() => ({ engine: "test", pages: [], blocked: [], budgetHit: false, error: null }), calls));
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe("https://example.co.za/");
    expect(calls[0].length).toBeGreaterThan(1);
  });

  it("without the browser, the browser-only checks are not measured", async () => {
    const r = gradeSite(await crawl(null));
    expect(check(r, "ease.no_errors").severity).toBe("not_measured");
    expect(check(r, "trust.files_load").severity).toBe("not_measured");
    expect(r.browser_test).toMatchObject({ ran: false });
  });

  it("page-to-page speed uses real-browser timings when it has them", async () => {
    const slow = fakeBrowser((home, inner) => ({
      engine: "test", blocked: [], budgetHit: false, error: null,
      pages: [page(home, { warm: false }), ...inner.map((u) => page(u, { loadMs: 2600 }))],
    }));
    const r = gradeSite(await crawl(slow));
    const c = check(r, "speed.page_to_page");
    expect(c.detail).toMatch(/real browser/);
    expect(c.score).toBe(0.35);
    expect(c.pages.length).toBeGreaterThan(0);
    expect(r.browser_test).toMatchObject({ ran: true, engine: "test" });
  });

  it("script errors and missing files are found and listed per page", async () => {
    const broken = fakeBrowser((home, inner) => ({
      engine: "test", blocked: [], budgetHit: false, error: null,
      pages: [
        page(home, { warm: false, jsErrors: ["menu is not defined"], failedFiles: [{ url: "https://example.co.za/logo.png", status: 404 }] }),
        ...inner.map((u) => page(u)),
      ],
    }));
    const r = gradeSite(await crawl(broken));
    const errors = check(r, "ease.no_errors");
    expect(errors.severity).not.toBe("pass");
    expect(errors.pages[0]).toMatchObject({ url: "https://example.co.za/", note: "menu is not defined" });
    const files = check(r, "trust.files_load");
    expect(files.score).toBe(0.5);
    expect(files.pages[0].note).toContain("logo.png answered 404");
  });

  it("without Google's data, its own browser numbers fill in, and the Google cap still applies", async () => {
    const r = gradeSite(await crawl(fakeBrowser((home) => ({
      engine: "test", blocked: [], budgetHit: false, error: null, pages: [page(home, { warm: false, lcpMs: 5200, cls: 0.3 })],
    }))));
    expect(check(r, "speed.main_content").severity).not.toBe("not_measured");
    expect(check(r, "speed.main_content").detail).toMatch(/our own browser test/);
    expect(check(r, "speed.stable").score).toBe(0);
    expect(r.google.measured).toBe(false);
    expect(["A", "B", "C", "D", "E", "F"]).toContain(r.grade);
  });

  it("a browser that fails does not fail the scan; its checks are not measured", async () => {
    const r = gradeSite(await crawl({ run: async () => Promise.reject(new Error("Chromium missing")) }));
    expect(r.reachable).toBe(true);
    expect(check(r, "ease.no_errors").severity).toBe("not_measured");
    expect(r.browser_test).toMatchObject({ ran: false, error: "Chromium missing" });
  });
});

/** A Lighthouse-shaped result with the given scores (0-1) and timings. */
const lhr = (perf: number, seo: number, lcp: number) => ({
  lighthouseResult: {
    categories: { performance: { score: perf }, accessibility: { score: 0.96 }, "best-practices": { score: 0.96 }, seo: { score: seo } },
    audits: {
      "largest-contentful-paint": { numericValue: lcp, score: lcp <= 2500 ? 1 : 0.3, title: "Largest Contentful Paint" },
      "cumulative-layout-shift": { numericValue: 0.01, score: 1, title: "CLS" },
      "total-blocking-time": { numericValue: 40, score: 1, title: "TBT" },
    },
  },
});

describe("grading with our own Lighthouse", () => {
  const lighthouse = (calls: string[] = []): LighthouseRunner => ({
    run: async (url) => (calls.push(url), { engine: "lighthouse test", result: normalise(lhr(0.72, 0.8, 3100)), blocked: [], error: null }),
  });
  const crawlWith = (lh: LighthouseRunner, pagespeed?: PageSpeedClient) =>
    new SiteCrawler({ maxPages: 5, fetcher: fakeWeb(goodSite()), lighthouse: lh, pagespeed }).crawl("https://example.co.za");

  it("fills in Google's scores when Google's test did not run, and says so", async () => {
    const r = gradeSite(await crawlWith(lighthouse()));
    const perf = check(r, "speed.google_mobile");
    expect(perf.severity).not.toBe("not_measured");
    expect(perf.detail).toMatch(/Lighthouse test \(run on our own server/);
    expect(perf.detail).toContain("72/100");
    expect(check(r, "seo.google_check").detail).toContain("80/100");
    expect(check(r, "speed.main_content").detail).toMatch(/Lighthouse test on our own server/);
    expect(r.lighthouse_test).toMatchObject({ ran: true, engine: "lighthouse test" });
  });

  it("is not Google's data: the 'no Google data' cap still applies", async () => {
    const r = gradeSite(await crawlWith(lighthouse()));
    expect(r.google.measured).toBe(false);
    expect(["A", "B", "C", "D", "E", "F"]).toContain(r.grade);
  });

  it("does not run when Google's test answered", async () => {
    const calls: string[] = [];
    const google = new PageSpeedClient("key", async () => ({ status: 200, body: JSON.stringify(lhr(0.95, 1, 1200)) }));
    const r = gradeSite(await crawlWith(lighthouse(calls), google));
    expect(calls).toHaveLength(0);
    expect(r.google.measured).toBe(true);
    expect(check(r, "speed.google_mobile").detail).toMatch(/^Google gives your site 95\/100/);
    expect(r.lighthouse_test).toMatchObject({ ran: false });
  });

  it("uses our own desktop result for computers, and the report says who measured", async () => {
    const opts: (LighthouseRunOptions | undefined)[] = [];
    const lh: LighthouseRunner = {
      run: async (_url, o) => (opts.push(o), {
        engine: "lighthouse test", result: normalise(lhr(0.5, 0.8, 3100)), desktop: normalise(lhr(0.93, 0.8, 1200)), blocked: [], error: null,
      }),
    };
    const r = gradeSite(await crawlWith(lh));
    expect(typeof opts[0]?.desktopDeadline).toBe("number");
    expect(check(r, "speed.google_mobile").detail).toContain("50/100 on mobile and 93/100 on computers");
    expect(check(r, "future.mobile_equal").detail).toBe("Computer speed 93/100 vs phone speed 50/100.");
    expect(check(r, "future.mobile_equal").severity).not.toBe("not_measured");
    expect(r.google).toMatchObject({ measured: false, source: "lighthouse_on_our_server" });
    expect(r.google.mobile?.scores.speed).toBe(50);
    expect(r.google.desktop?.scores.speed).toBe(93);
    expect(r.lighthouse_test).toMatchObject({ ran: true, desktop_ran: true });
  });

  it("without a desktop result, computer checks stay not measured", async () => {
    const r = gradeSite(await crawlWith(lighthouse()));
    expect(check(r, "future.mobile_equal").severity).toBe("not_measured");
    expect(r.google.desktop).toBeNull();
    expect(r.lighthouse_test).toMatchObject({ ran: true, desktop_ran: false });
  });

  it("Google's numbers are labelled as Google's", async () => {
    const google = new PageSpeedClient("key", async () => ({ status: 200, body: JSON.stringify(lhr(0.95, 1, 1200)) }));
    const r = gradeSite(await crawlWith(lighthouse(), google));
    expect(r.google).toMatchObject({ measured: true, source: "google" });
  });

  it("a Lighthouse failure leaves the Google checks not measured, without failing the scan", async () => {
    const r = gradeSite(await crawlWith({ run: async () => Promise.reject(new Error("no Chromium")) }));
    expect(r.reachable).toBe(true);
    expect(check(r, "speed.google_mobile").severity).toBe("not_measured");
    expect(r.lighthouse_test).toMatchObject({ ran: false, error: "no Chromium" });
  });
});
