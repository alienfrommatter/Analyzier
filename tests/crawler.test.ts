import { describe, expect, it } from "vitest";
import { SiteCrawler, pageKey } from "@/lib/grader/crawler";
import { SsrfBlockedError } from "@/lib/net/ssrf";
import { fakeWeb, goodSite, html, para } from "./helpers";

const B = "https://example.co.za";

describe("crawler", () => {
  it("crawls the home page first, then menu pages, within the page limit", async () => {
    const log: string[] = [];
    const site = await new SiteCrawler({ maxPages: 3, fetcher: fakeWeb(goodSite(), log) }).crawl("example.co.za");
    expect(site.reachable).toBe(true);
    expect(site.https).toBe(true);
    expect(site.pages.map((p) => p.url)).toEqual([`${B}/`, `${B}/services`, `${B}/about`]);
    expect(site.depth[pageKey(`${B}/services`)]).toBe(1);
  });

  it("reads robots.txt, sitemap, llms.txt, the 404 test and http->https", async () => {
    const site = await new SiteCrawler({ maxPages: 5, fetcher: fakeWeb(goodSite()) }).crawl(B);
    expect(site.robotsTxt).toContain("Sitemap:");
    expect(site.sitemap).toBe(true);
    expect(site.llmsTxt).toBe(false);
    expect(site.notFoundOk).toBe(true);
    expect(site.httpRedirectsToHttps).toBe(true);
  });

  it("records broken internal links with the page they were found on", async () => {
    const pages = goodSite();
    pages[`${B}/`] = { body: html("Home", para(20) + `<a href="/old-page">Old</a>`) };
    const site = await new SiteCrawler({ maxPages: 10, fetcher: fakeWeb(pages) }).crawl(B);
    expect(site.brokenLinks).toContainEqual({ url: `${B}/old-page`, status: 404, foundOn: `${B}/` });
  });

  it("skips admin, cart and file links, and never leaves the site", async () => {
    const log: string[] = [];
    const pages = goodSite();
    pages[`${B}/`] = { body: html("Home", `<a href="/wp-admin/">a</a><a href="/cart">c</a><a href="/brochure.pdf">b</a><a href="https://other.com/">x</a><a href="/?a=1&b=2">f</a>`) };
    await new SiteCrawler({ maxPages: 25, fetcher: fakeWeb(pages, log) }).crawl(B);
    expect(log.some((u) => /wp-admin|\/cart|\.pdf|other\.com|a=1/.test(u))).toBe(false);
  });

  it("reports an unreachable site without throwing", async () => {
    const site = await new SiteCrawler({ fetcher: fakeWeb({ [`${B}/`]: { status: 0 } }) }).crawl(B);
    expect(site.reachable).toBe(false);
    expect(site.error).toBeTruthy();
  });

  it("refuses internal addresses before fetching anything", async () => {
    const log: string[] = [];
    await expect(new SiteCrawler({ fetcher: fakeWeb({}, log) }).crawl("http://192.168.0.1/")).rejects.toThrow(SsrfBlockedError);
    expect(log).toEqual([]);
  });

  it("a domain that does not exist is an unreachable site with a plain message", async () => {
    const guard = async () => {
      throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
    };
    const site = await new SiteCrawler({ fetcher: fakeWeb({}), guard }).crawl("exampel.co.za");
    expect(site.reachable).toBe(false);
    expect(site.error).toMatch(/check the spelling/);
  });

  it("temporary DNS trouble is thrown so the job is retried", async () => {
    const guard = async () => {
      throw Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN" });
    };
    await expect(new SiteCrawler({ fetcher: fakeWeb({}), guard }).crawl("example.co.za")).rejects.toThrow(/EAI_AGAIN/);
  });
});
