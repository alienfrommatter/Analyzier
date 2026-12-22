import { describe, expect, it } from "vitest";
import type { BrowserRunner } from "@/lib/grader/browser";
import { SiteCrawler } from "@/lib/grader/crawler";
import { gradeSite } from "@/lib/grader/grader";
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
