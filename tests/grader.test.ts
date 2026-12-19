import { describe, expect, it } from "vitest";
import { SiteCrawler } from "@/lib/grader/crawler";
import { gradeSite, RULES_VERSION } from "@/lib/grader/grader";
import { applyCaps, BANDS, fromPoints, MAX_POINTS } from "@/lib/grader/grade";
import { AREAS } from "@/lib/grader/checks";
import { fakeWeb, goodSite, html } from "./helpers";

const crawl = (pages = goodSite(), url = "https://example.co.za") => new SiteCrawler({ maxPages: 5, fetcher: fakeWeb(pages) }).crawl(url);

describe("grading", () => {
  it("areas add up to 1000 points", () => {
    expect(Object.values(AREAS).reduce((a, b) => a + b.points, 0)).toBe(MAX_POINTS);
  });

  it("bands run F..SSS from the points", () => {
    expect(BANDS.map(([g]) => g)).toEqual(["SSS", "SS", "S", "A", "B", "C", "D", "E", "F"]);
    expect(fromPoints(1000)).toBe("SSS");
    expect(fromPoints(969)).toBe("SS");
    expect(fromPoints(0)).toBe("F");
  });

  it("produces a full, versioned report with 87 checks", async () => {
    const r = gradeSite(await crawl());
    expect(r.checks).toHaveLength(87);
    expect(r.rules_version).toBe(RULES_VERSION);
    expect(r.points).toBeGreaterThan(0);
    expect(r.points).toBeLessThanOrEqual(MAX_POINTS);
    expect(Object.keys(r.areas)).toEqual(Object.keys(AREAS));
  });

  it("is strict: no Google data caps the grade at A", async () => {
    const r = gradeSite(await crawl());
    expect(r.google.measured).toBe(false);
    expect(["A", "B", "C", "D", "E", "F"]).toContain(r.grade);
    const top = { reachable: true, https: true, flaggedHacked: false, criticalCount: 0, highCount: 0, mediumCount: 0, googleMeasured: false, lowestAreaPercent: 100 };
    const capped = applyCaps("SSS", top);
    expect(capped.grade).toBe("A");
    expect(capped.caps.map((c) => c.reason).join(" ")).toMatch(/Google/i);
  });

  it("an unreachable site is F", async () => {
    const r = gradeSite(await crawl({ "https://down.co.za/": { status: 0 } }, "https://down.co.za"));
    expect(r.grade).toBe("F");
    expect(r.reachable).toBe(false);
  });

  it("a site without HTTPS cannot score above D", async () => {
    const pages = Object.fromEntries(Object.entries(goodSite()).map(([k, v]) => [k.replace("https://", "http://"), v]));
    pages["http://example.co.za/"] = goodSite()["https://example.co.za/"];
    const r = gradeSite(await crawl(pages, "http://example.co.za"));
    expect(["D", "E", "F"]).toContain(r.grade);
  });

  it("spam on the site flags it as hacked and fails it", async () => {
    const pages = goodSite();
    pages["https://example.co.za/"] = { body: html("Example", "<p>Buy cheap viagra and casino bonus online payday loans now.</p>".repeat(5)) };
    const r = gradeSite(await crawl(pages));
    expect(r.flagged_hacked).toBe(true);
    expect(r.grade).toBe("F");
  });

  it("caps work on their own", () => {
    const base = { reachable: true, https: true, flaggedHacked: false, criticalCount: 0, highCount: 0, mediumCount: 0, googleMeasured: true, lowestAreaPercent: 100 };
    expect(applyCaps("SSS", base).grade).toBe("SSS");
    expect(applyCaps("SSS", { ...base, criticalCount: 1 }).grade).toBe("C");
    expect(applyCaps("SSS", { ...base, criticalCount: 3 }).grade).toBe("D");
    expect(applyCaps("SSS", { ...base, highCount: 1 }).grade).toBe("A");
    expect(applyCaps("SSS", { ...base, mediumCount: 1 }).grade).toBe("SS");
    expect(applyCaps("SSS", { ...base, lowestAreaPercent: 89 }).grade).toBe("S");
  });
});
