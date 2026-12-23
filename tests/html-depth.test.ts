import { describe, expect, it } from "vitest";
import { parse as parse5Document } from "parse5";
import { MAX_NESTING, nestingDepth } from "@/lib/grader/html-depth";
import { parsePage } from "@/lib/grader/page-parser";
import { SiteCrawler } from "@/lib/grader/crawler";
import { gradeSite } from "@/lib/grader/grader";
import { fakeWeb, goodSite, html } from "./helpers";

/** The depth parse5 really builds, walked without recursion (so the test itself can't overflow). */
function parse5Depth(h: string): number {
  type N = { childNodes?: N[] };
  let max = 0;
  const st: [N, number][] = [[parse5Document(h, { scriptingEnabled: true }) as unknown as N, 0]];
  while (st.length) {
    const [n, d] = st.pop()!;
    if (d > max) max = d;
    for (const c of n.childNodes ?? []) st.push([c, d + 1]);
  }
  return max;
}

const page = (body: string) => ({ url: "https://example.com/", finalUrl: "https://example.com/", status: 200, ttfbMs: 1, loadMs: 1, headers: {}, body, error: null });
const rep = (s: string, n: number) => s.repeat(n);

describe("nesting depth scan", () => {
  it("sees ordinary pages as shallow", () => {
    const icons = "<svg viewBox='0 0 9 9'>" + rep("<path d='M0 0h9'/>", 2000) + "</svg>";
    const lists = "<ul>" + rep("<li>item", 3000) + "</ul>" + rep("<p>para", 3000);
    const table = "<table>" + rep("<tr><td>a<td>b", 3000) + "</table>";
    const script = "<script>" + rep("document.write('<div>');", 3000) + "</script>";
    const body = html("Fine", icons + lists + table + script + "<br/><img src=x><input>");
    expect(nestingDepth(body)).toBeLessThan(20);
    expect(parsePage(page(body)).isHtml).toBe(true);
  });

  // Each trick could hide nesting from a naive scan while parse5 still builds it deep.
  const tricks: Record<string, (n: number) => string> = {
    "plain divs": (n) => rep("<div>", n),
    "<div/> (not self-closing in HTML)": (n) => rep("<div/>", n),
    "quote inside an attribute": (n) => rep(`<div title="a<b>c">`, n),
    "closing tag inside a quoted value": (n) => rep(`<div title="></div>">`, n),
    "closing tag inside a single-quoted value": (n) => rep(`<div data-x='></div>'>`, n),
    "unknown tag names": (n) => rep("<div.x></div>", n),
    "names with a < in them": (n) => rep("<x<y>", n),
    "comment that ends at once": (n) => "<!-->" + rep("<span>", n) + "-->",
    "comment ending --!>": (n) => "<!-- a --!>" + rep("<span>", n) + "-->",
    "HTML breaking out of SVG": (n) => "<svg>" + rep("<div/>", n),
    "HTML inside foreignObject": (n) => "<svg><foreignObject>" + rep("<section/>", n),
    "svg title is not raw text": (n) => "<svg><title>" + rep("<g>", n),
    "nested tables": (n) => rep("<table><td>", n),
    "stray closing tags": (n) => rep("<span></x>", n),
    "unclosed formatting tags": (n) => "<p>" + rep("<b><i>", n / 2),
    "bogus comment": (n) => "<!x>" + rep("<em>", n),
  };
  for (const [name, make] of Object.entries(tricks)) {
    it(`is not fooled by ${name}`, () => {
      const h = "<!doctype html><html><body>" + make(2400);
      const real = parse5Depth(h);
      const est = nestingDepth(h);
      expect(real).toBeGreaterThan(4 * MAX_NESTING); // the trick really does build a deep tree
      expect(est).toBeGreaterThan(MAX_NESTING); // and the scan catches it
    });
  }

  it("never reports more than parse5 builds, on the ordinary page", () => {
    const body = html("Fine", rep("<section><div><span>x</span></div></section>", 200));
    expect(nestingDepth(body)).toBeLessThanOrEqual(parse5Depth(body));
  });

  it("stays fast on 3 MB hostile pages", () => {
    const bodies = [
      rep("<div>", 600_000),
      rep(`<a b="`, 500_000),
      rep("<", 3_000_000),
      rep("<!--", 750_000),
      rep("</x>", 750_000),
      rep("<svg>", 600_000),
    ];
    for (const b of bodies) {
      const t = Date.now();
      nestingDepth(b);
      expect(Date.now() - t).toBeLessThan(1500);
    }
  });
});

describe("parser on hostile pages", () => {
  it("reports a too-deep page instead of parsing it", () => {
    const t = Date.now();
    const p = parsePage(page("<html><body>" + rep("<div>", 600_000)));
    expect(Date.now() - t).toBeLessThan(2000);
    expect(p.isHtml).toBe(false);
    expect(p.nesting).toBeGreaterThan(MAX_NESTING);
  });

  it("parses a page just under the limit without overflowing", () => {
    // 500 counted levels; parse5 builds about 4 levels for each (table > tbody > tr > td).
    const p = parsePage(page("<html><body>" + rep("<table><td>", 500) + "Hello"));
    expect(p.isHtml).toBe(true);
    expect(p.nesting).toBeLessThanOrEqual(MAX_NESTING);
  });

  it("is quick on huge flat pages and long runs of text", () => {
    for (const body of [rep("<p>a</p>", 330_000), "<p>" + rep("a", 2_900_000), "<p>" + rep("a.", 1_400_000) + "@", "<p>" + rep("1 ", 1_400_000)]) {
      const t = Date.now();
      parsePage(page(body));
      expect(Date.now() - t).toBeLessThan(15_000);
    }
  }, 120_000);

  it("still finds email addresses", () => {
    expect(parsePage(page(html("Hi", "<p>Write to sales@example.co.za today.</p>"))).emailText).toBe(true);
    expect(parsePage(page(html("Hi", "<p>No address here @ all.</p>"))).emailText).toBe(false);
  });
});

describe("the future.sound_structure check", () => {
  it("names too-deep pages and passes sound ones", async () => {
    const pages = goodSite();
    const ok = gradeSite(await new SiteCrawler({ maxPages: 5, fetcher: fakeWeb(pages) }).crawl("https://example.co.za"));
    expect(ok.checks.find((c) => c.id === "future.sound_structure")?.score).toBe(1);

    pages["https://example.co.za/about"] = { body: html("About", rep("<div>", 5000)) };
    const bad = gradeSite(await new SiteCrawler({ maxPages: 5, fetcher: fakeWeb(pages) }).crawl("https://example.co.za"));
    const c = bad.checks.find((x) => x.id === "future.sound_structure")!;
    expect(c.score).toBe(0);
    expect(c.pages.map((p) => p.url)).toEqual(["https://example.co.za/about"]);
  });
});
