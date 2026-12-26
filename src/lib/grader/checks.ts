/**
 * All graded checks: 87 checks across ten areas worth 1000 points.
 *
 * Every check has:
 *   - a plain-language hint (free plan),
 *   - the exact fault, the fix and the affected pages (paid plan).
 * Strictness: partial coverage is squared (90% of pages fine -> 0.81), so a
 * site cannot score well while leaving problems on some pages.
 *
 * Called by: grader.ts.
 */
import { makeCheck, type Check, type PageNote, type Problem } from "./check";
import type { BrowserPageMetrics, PageFacts, PsiResult, SiteData } from "./types";
import { createHash } from "node:crypto";
import { MAX_NESTING } from "./html-depth";

export const AREAS: Record<string, { label: string; question: string; points: number }> = {
  speed: { label: "Speed", question: "How fast do your pages open, and how quick is it to move between them?", points: 150 },
  seo: { label: "Found on Google", question: "Can people find you when they search on Google?", points: 130 },
  geo: { label: "Found by AI assistants", question: "Can ChatGPT, Gemini and other AI tools understand and recommend you?", points: 110 },
  content: { label: "Words & content", question: "Is your writing clear, complete and finished?", points: 110 },
  images: { label: "Pictures & media", question: "Are your pictures clear, light and described?", points: 80 },
  design: { label: "Look & feel", question: "Does your site look tidy and consistent on every screen?", points: 80 },
  ease: { label: "Easy to use", question: "Can every visitor find what they need without effort?", points: 100 },
  trust: { label: "Safe & trusted", question: "Is your site secure and does it look trustworthy?", points: 90 },
  business: { label: "Your services & sales", question: "Does your site explain what you sell and make it easy to buy or contact you?", points: 100 },
  future: { label: "Ready for tomorrow", question: "Is your site built with today's technology, ready for what comes next?", points: 50 },
};

export const AI_BOTS = ["GPTBot", "OAI-SearchBot", "ClaudeBot", "PerplexityBot", "Google-Extended", "CCBot"];

const SUSPICIOUS_HOST = /(coinhive|cryptoloot|coin-hive|jsecoin|\.tk$|\.top$|\.xyz$)/i;
const BUSINESS_TYPES = ["Organization", "LocalBusiness", "Corporation", "ProfessionalService", "Store", "Restaurant", "MedicalBusiness", "LegalService", "HomeAndConstructionBusiness", "AutomotiveBusiness", "FinancialService", "Person"];

const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
const fileName = (src: string) => {
  try {
    return new URL(src).pathname.split("/").pop() || src;
  } catch {
    return src.split("/").pop() || src;
  }
};
const round1 = (n: number) => Math.round(n * 10) / 10;

/** True when robots.txt blocks the whole site for this agent (falls back to "*"). */
export function robotsBlocksAll(robotsTxt: string | null, agent: string): boolean {
  if (!robotsTxt) return false;
  const groups: { agents: string[]; rules: [string, string][] }[] = [];
  let lastWasAgent = false;
  for (const raw of robotsTxt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    if (line === "" || !line.includes(":")) continue;
    const i = line.indexOf(":");
    const k = line.slice(0, i).trim().toLowerCase();
    const v = line.slice(i + 1).trim();
    if (k === "user-agent") {
      if (!lastWasAgent) groups.push({ agents: [], rules: [] });
      groups[groups.length - 1].agents.push(v.toLowerCase());
      lastWasAgent = true;
    } else {
      lastWasAgent = false;
      if (groups.length) groups[groups.length - 1].rules.push([k, v]);
    }
  }
  const pick =
    groups.find((g) => g.agents.includes(agent.toLowerCase())) ?? groups.find((g) => g.agents.includes("*"));
  if (!pick) return false;
  let disallowAll = false;
  for (const [k, v] of pick.rules) {
    if (k === "disallow" && v === "/") disallowAll = true;
    if (k === "allow" && v === "/") return false;
  }
  return disallowAll;
}

export class Checks {
  private checks: Check[] = [];
  private site!: SiteData;
  private pages: PageFacts[] = [];
  private home: PageFacts | null = null;

  run(site: SiteData): Check[] {
    this.checks = [];
    this.site = site;
    this.pages = site.pages.filter((p) => p.status === 200 && p.isHtml);
    this.home = this.pages[0] ?? null;
    this.speed();
    this.seo();
    this.geo();
    this.content();
    this.images();
    this.design();
    this.ease();
    this.trust();
    this.business();
    this.future();
    return this.checks;
  }

  // ---------------------------------------------------------------- helpers
  private add(area: string, id: string, label: string, weight: number, score: number | null, worst: Problem, hint: string, detail = "", fix = "", pages: PageNote[] = []) {
    this.checks.push(makeCheck(id, area, label, weight, score, worst, hint, detail, fix, pages));
  }
  /** Share of pages without the problem, squared (strict). */
  private ratioOk(bad: number): number | null {
    const n = this.pages.length;
    return n ? (1 - Math.min(bad, n) / n) ** 2 : null;
  }
  /** Google's result; our own Lighthouse run (phone, and desktop when it had time) when Google's is missing. */
  private psi(strategy: "mobile" | "desktop"): Partial<PsiResult> {
    const own = strategy === "mobile" ? this.site.lighthouse?.result : this.site.lighthouse?.desktop;
    return this.site.pagespeed?.[strategy] ?? own ?? {};
  }
  /** True when the Google-style numbers come from our own Lighthouse run. */
  private localLh(): boolean {
    return !this.site.pagespeed?.mobile && !!this.site.lighthouse?.result;
  }
  /** Who measured the Google-style numbers, for detail text. */
  private src(): string {
    return this.localLh() ? "Google's Lighthouse test (run on our own server, because Google's online test did not run)" : "Google";
  }
  private auditScore(id: string): number | null {
    return this.psi("mobile").audits?.[id]?.score ?? null;
  }
  private auditTitles(category: string): string {
    const fails = Object.values(this.psi("mobile").audits ?? {}).filter(
      (a) => a.category === category && a.score !== null && a.score < 0.9,
    );
    return fails.length ? `${this.localLh() ? "Lighthouse" : "Google"} lists: ${fails.slice(0, 8).map((a) => a.title).join("; ")}.` : "";
  }
  private anyPage(fn: (p: PageFacts) => boolean): boolean {
    return this.pages.some(fn);
  }
  private allTypes(): string[] {
    return [...new Set(this.pages.flatMap((p) => p.jsonldTypes))];
  }
  /** Pages the real browser opened without trouble (empty when it did not run). */
  private browsed(): BrowserPageMetrics[] {
    return (this.site.browser?.pages ?? []).filter((p) => !p.error && p.status !== null && p.status < 400);
  }
  private browserHome(): BrowserPageMetrics | null {
    const b = this.browsed();
    return b.length && !b[0].warm ? b[0] : null;
  }
  private has(): number | null {
    return this.pages.length ? 1 : null;
  }

  // ------------------------------------------------------------ SPEED (150)
  private speed() {
    const m = this.psi("mobile");
    const d = this.psi("desktop");
    const perf = m.scores?.performance ?? null;
    const opps = (m.opportunities ?? []).slice(0, 6);
    const oppText = opps.length
      ? `Biggest time savers ${this.localLh() ? "Lighthouse" : "Google"} found: ${opps.map((o) => `${o.title} (saves about ${round1(o.savingsMs / 1000)}s)`).join("; ")}.`
      : "";
    const dPerf = d.scores?.performance ?? null;
    this.add("speed", "speed.google_mobile", "Google speed score on mobile phones", 4,
      perf === null ? null : perf >= 90 ? 1 : (perf / 90) ** 2, "critical",
      "Your website is slow on mobile phones, where most of your visitors are. Speeding it up keeps people from leaving.",
      perf === null ? "" : `${this.src()} gives your site ${perf}/100 on mobile${dPerf !== null ? ` and ${dPerf}/100 on computers` : ""}. We need 90 or more.`,
      oppText || "Compress pictures, remove unused code and plugins, and use caching on your hosting.");

    // Google's numbers first; our own browser test when Google's did not run.
    const bh = this.browserHome();
    const ours = " (measured by our own browser test, because Google's test did not run)";
    const lhNote = this.localLh() ? " (measured by Google's Lighthouse test on our own server)" : "";
    const lcpOurs = m.metrics?.lcpMs == null && bh?.lcpMs != null;
    const lcp = m.metrics?.lcpMs ?? bh?.lcpMs ?? null;
    this.add("speed", "speed.main_content", "Main picture or headline shows up quickly", 2,
      lcp === null ? null : lcp <= 2500 ? 1 : lcp <= 4000 ? 0.6 : Math.max(0, 0.4 - (lcp - 4000) / 10000), "high",
      "The biggest thing on your page (usually the top picture or headline) takes too long to appear.",
      lcp === null ? "" : `On a phone, your main content appears after ${round1(lcp / 1000)} seconds. It should be 2.5 seconds or less (Largest Contentful Paint)${lcpOurs ? ours : lhNote}.`,
      "Make the top picture smaller (under 200 KB, WebP format), load it first, and avoid sliders at the top of the page.");

    const clsOurs = m.metrics?.cls == null && bh?.cls != null;
    const cls = m.metrics?.cls ?? bh?.cls ?? null;
    this.add("speed", "speed.stable", "Page does not jump around while loading", 1,
      cls === null ? null : cls <= 0.1 ? 1 : cls <= 0.25 ? 0.5 : 0, "medium",
      "Parts of your page move around while it loads, which makes people tap the wrong thing.",
      cls === null ? "" : `Layout shift score is ${cls}. It should be 0.1 or less (Cumulative Layout Shift)${clsOurs ? ours : lhNote}.`,
      "Give every picture, video and advert a fixed width and height so space is saved for it before it loads.");

    const tbtOurs = m.metrics?.tbtMs == null && bh?.tbtMs != null;
    const tbt = m.metrics?.tbtMs ?? bh?.tbtMs ?? null;
    this.add("speed", "speed.reacts", "Page reacts quickly when tapped", 1,
      tbt === null ? null : tbt <= 200 ? 1 : tbt <= 600 ? 0.5 : 0, "high",
      "Your page freezes for a moment before buttons respond.",
      tbt === null ? "" : `The page is blocked for ${Math.round(tbt)} ms while loading. It should be under 200 ms (Total Blocking Time)${tbtOurs ? ours : lhNote}.`,
      "Remove plugins and scripts you do not need, and delay chat widgets and trackers until after the page has loaded.");

    const ttfb = this.home?.ttfbMs ?? null;
    this.add("speed", "speed.server", "Your web server answers quickly", 1,
      ttfb === null ? null : ttfb <= 200 ? 1 : ttfb <= 600 ? 0.7 : ttfb <= 1000 ? 0.4 : 0, "high",
      "Your web hosting is slow to respond before anything even starts loading.",
      ttfb === null ? "" : `Your server took ${ttfb} ms to start answering. It should be under 200 ms (Time To First Byte).`,
      "Turn on page caching, upgrade to faster hosting, or use a content delivery network (CDN).");

    // Page to page (product to product on a shop). Best evidence: a real browser
    // moving from page to page in one tab (warm cache, scripts and pictures included).
    // Without it, the time to download each page's HTML.
    const shop = this.anyPage((p) => p.ecommerce);
    const label = shop ? "Moving from product to product is quick" : "Moving from page to page is quick";
    const hint = shop ? "Opening one product after another is slow, and shoppers give up." : "Each new page takes too long to open, so visitors give up before they see your offer.";
    const fix = "Cache your pages, shrink pictures, and remove heavy scripts that load on every page.";
    const warm = this.browsed().filter((p) => p.warm && p.loadMs !== null);
    if (warm.length) {
      const avg = Math.round(sum(warm.map((p) => p.loadMs!)) / warm.length);
      const slow = [...warm].sort((a, b) => b.loadMs! - a.loadMs!).filter((p) => p.loadMs! > 1000).slice(0, 10);
      this.add("speed", "speed.page_to_page", label, 2,
        avg <= 1000 ? 1 : avg <= 2000 ? 0.7 : avg <= 3500 ? 0.35 : 0, "high", hint,
        `In a real browser on a phone, moving to your other pages took ${avg} ms on average until each page had fully loaded. It should be under 1 second.`,
        fix, slow.map((p) => ({ url: p.url, note: `Took ${p.loadMs} ms to fully load` })));
    } else {
      const inner = this.pages.slice(1).filter((p) => p.loadMs !== null);
      const avg = inner.length ? Math.round(sum(inner.map((p) => p.loadMs!)) / inner.length) : null;
      const slow = [...inner].sort((a, b) => b.loadMs! - a.loadMs!).filter((p) => p.loadMs! > 800).slice(0, 10);
      this.add("speed", "speed.page_to_page", label, 2,
        avg === null ? null : avg <= 800 ? 1 : avg <= 1500 ? 0.7 : avg <= 3000 ? 0.35 : 0, "high", hint,
        avg === null ? "" : `Your other pages took ${avg} ms on average to load. They should take under 800 ms.`,
        fix, slow.map((p) => ({ url: p.url, note: `Took ${p.loadMs} ms` })));
    }

    const bytes = m.totalBytes ?? null;
    this.add("speed", "speed.page_weight", "Pages are light to download", 1,
      bytes === null ? null : bytes <= 1_600_000 ? 1 : bytes <= 3_000_000 ? 0.5 : bytes <= 5_000_000 ? 0.2 : 0, "medium",
      "Your pages are heavy, which costs visitors mobile data and time.",
      bytes === null ? "" : `Your home page downloads ${round1(bytes / 1048576)} MB. Aim for under 1.6 MB.`,
      "Compress pictures and videos, and remove fonts, sliders and plugins you do not use.");

    const enc = (this.home?.headers["content-encoding"] ?? "").toLowerCase();
    this.add("speed", "speed.compression", "Files are squeezed before sending", 0.5,
      this.home ? (["gzip", "br", "zstd", "deflate"].includes(enc) ? 1 : 0) : null, "medium",
      "Your server sends files at full size instead of squeezing them first.",
      "Your home page is sent without compression (no gzip or Brotli).",
      "Ask your host to switch on gzip or Brotli compression. It is usually a single setting.");
  }

  // ------------------------------------------------------------- SEO (130)
  private seo() {
    const n = this.pages.length;
    const count = (vals: string[]) => vals.reduce<Record<string, number>>((acc, v) => ((acc[v] = (acc[v] ?? 0) + 1), acc), {});

    const titles = count(this.pages.map((p) => p.title.toLowerCase()).filter(Boolean));
    const badTitles: PageNote[] = [];
    for (const p of this.pages) {
      const len = [...p.title].length;
      if (len === 0) badTitles.push({ url: p.url, note: "No page title" });
      else if (len < 30 || len > 60) badTitles.push({ url: p.url, note: `Title is ${len} characters ("${p.title.slice(0, 70)}"). Use 30-60.` });
      else if ((titles[p.title.toLowerCase()] ?? 0) > 1) badTitles.push({ url: p.url, note: "Same title as another page" });
    }
    this.add("seo", "seo.titles", "Every page has a clear, unique title", 2, this.ratioOk(badTitles.length), "high",
      "Some page titles (the words shown in Google results and on the browser tab) are missing, too short, too long or repeated.",
      `${badTitles.length} of ${n} pages have a title problem.`,
      'Give each page its own title of 30-60 characters: what the page offers, then your business name. Example: "Emergency Plumber in Cape Town | Acme Plumbing".',
      badTitles);

    const descs = count(this.pages.map((p) => p.metaDescription.toLowerCase()).filter(Boolean));
    const badDescs: PageNote[] = [];
    for (const p of this.pages) {
      const len = [...p.metaDescription].length;
      if (len === 0) badDescs.push({ url: p.url, note: "No description" });
      else if (len < 70 || len > 160) badDescs.push({ url: p.url, note: `Description is ${len} characters. Use 70-160.` });
      else if ((descs[p.metaDescription.toLowerCase()] ?? 0) > 1) badDescs.push({ url: p.url, note: "Same description as another page" });
    }
    this.add("seo", "seo.descriptions", "Every page has a short summary for Google", 2, this.ratioOk(badDescs.length), "medium",
      "Some pages are missing the short summary Google shows under your link, so fewer people click.",
      `${badDescs.length} of ${n} pages have a summary (meta description) problem.`,
      'Write a 70-160 character summary for each page that says what you offer and invites a click, e.g. "Same-day repairs, fixed prices, 5-star reviews. Call now for a free quote."',
      badDescs);

    const badH1 = this.pages
      .filter((p) => p.h1.length !== 1)
      .map((p) => ({ url: p.url, note: p.h1.length === 0 ? "No main heading" : `${p.h1.length} main headings (should be 1)` }));
    this.add("seo", "seo.one_heading", "Each page has one main heading", 1.5, this.ratioOk(badH1.length), "medium",
      "Some pages have no main heading, or several, which confuses Google about what the page is about.",
      `${badH1.length} pages do not have exactly one main heading (H1).`,
      "Give every page exactly one main heading that says what the page is about.", badH1);

    const noindex = this.pages.filter((p) => p.robotsMeta.includes("noindex"));
    const blockedAll = robotsBlocksAll(this.site.robotsTxt, "*");
    this.add("seo", "seo.indexable", "Google is allowed to list your pages", 3,
      n ? (blockedAll || this.home?.robotsMeta.includes("noindex") ? 0 : this.ratioOk(noindex.length)) : null, "critical",
      "Parts of your website are telling Google not to show them in search results.",
      blockedAll ? "Your robots.txt file blocks all search engines from your whole site." : `${noindex.length} pages carry a "noindex" tag that hides them from Google.`,
      'Remove "Disallow: /" from robots.txt and remove the noindex tag from pages you want customers to find. This is often a setting left on from when the site was being built.',
      noindex.map((p) => ({ url: p.url, note: "Hidden from Google (noindex)" })));

    this.add("seo", "seo.sitemap", "Google has a map of your pages", 1,
      this.site.sitemap === null ? null : this.site.sitemap ? 1 : 0, "medium",
      "Your site has no page map (sitemap) to help Google find all your pages.",
      "No sitemap was found at /sitemap.xml or in robots.txt.",
      "Create a sitemap (most website builders and SEO plugins do this for you) and submit it in Google Search Console.");

    const noCanon = this.pages.filter((p) => p.canonical === "").map((p) => ({ url: p.url, note: "No canonical tag" }));
    this.add("seo", "seo.canonical", "Each page says which address is the official one", 1, this.ratioOk(noCanon.length), "low",
      "Some pages do not tell Google which web address is the official one, which can split your ranking.",
      `${noCanon.length} pages have no canonical tag.`,
      "Add a canonical tag to every page pointing at its own preferred address.", noCanon);

    this.add("seo", "seo.language", "Your site says which language it is in", 0.5,
      this.home ? (this.home.lang !== "" ? 1 : 0) : null, "low",
      "Your site does not tell Google and screen readers what language it is written in.",
      "The <html> tag has no lang attribute.",
      'Add lang="en" (or your language) to the <html> tag of every page.');

    const broken = this.site.brokenLinks;
    this.add("seo", "seo.broken_links", "No broken links", 1.5,
      this.site.reachable ? (broken.length === 0 ? 1 : broken.length <= 2 ? 0.5 : 0) : null, "high",
      "Some links on your site lead to pages that do not exist.",
      `${broken.length} broken links found.`,
      "Fix or remove each broken link, or redirect the old address to the right page.",
      broken.map((b) => ({ url: b.foundOn, note: `Links to ${b.url} which returns error ${b.status}` })));

    const vague = sum(this.pages.map((p) => p.vagueLinks));
    this.add("seo", "seo.link_words", "Links say where they go", 0.5,
      n ? (vague === 0 ? 1 : vague <= 3 ? 0.6 : 0.2) : null, "low",
      'Some links just say "click here" or "read more", which tells Google and visitors nothing.',
      `${vague} links use vague words like "click here" or "read more".`,
      'Change link words to say where they go, e.g. "See our roofing prices" instead of "click here".');

    const s = this.psi("mobile").scores?.seo ?? null;
    this.add("seo", "seo.google_check", "Google's own search check", 1.5,
      s === null ? null : s >= 95 ? 1 : (s / 95) ** 2, "high",
      "Google's own search check found basic problems on your home page.",
      s === null ? "" : `The search score from ${this.src()} for your home page is ${s}/100. We require 95 or more.`,
      this.auditTitles("seo") || 'Fix the items listed in Google PageSpeed Insights under "SEO".');

    const og = this.home?.og;
    this.add("seo", "seo.sharing", "Looks good when shared on social media", 0.5,
      og ? (og.title !== "" ? 0.5 : 0) + (og.image !== "" ? 0.5 : 0) : null, "low",
      "When someone shares your link on WhatsApp or Facebook, it shows no proper title or picture.",
      `Your home page is missing ${[og?.title === "" ? "og:title" : null, og?.image === "" ? "og:image" : null].filter(Boolean).join(" and ")}.`,
      "Add Open Graph tags (og:title, og:description, og:image) so shared links show a picture and title.");

    // Does each page's title/summary match what the page is about (services vs SEO)?
    const mismatch: PageNote[] = [];
    let checked = 0;
    for (const p of this.pages.slice(1)) {
      const h1 = p.h1[0] ?? "";
      const words = h1.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => [...w].length > 3);
      if (!words.length) continue;
      checked++;
      const hay = `${p.title} ${p.metaDescription}`.toLowerCase();
      const hits = words.filter((w) => hay.includes(w)).length;
      if (hits / words.length < 0.5) mismatch.push({ url: p.url, note: `Page is about "${h1}" but its title is "${p.title.slice(0, 70)}"` });
    }
    this.add("seo", "seo.pages_match_services", "Each page's title matches the service on that page", 1.5,
      checked ? (1 - mismatch.length / checked) ** 2 : null, "medium",
      "Some pages talk about one service but tell Google something different, so they do not show up for the right searches.",
      `${mismatch.length} of ${checked} service and content pages have a title that does not match their heading.`,
      'For each service page, use the service name and your area in both the title and the main heading, e.g. "Geyser Repairs in Durban".',
      mismatch);
  }

  // ------------------------------------------------------------- GEO (110)
  private geo() {
    const types = this.allTypes();
    this.add("geo", "geo.structured_data", "Your site has labelled business information", 2,
      this.has() && (types.length ? 1 : 0), "high",
      "Your site has no hidden labels (structured data) that tell Google and AI assistants the facts about your business.",
      types.length ? `Found: ${types.slice(0, 10).join(", ")}.` : "No structured data (JSON-LD / schema.org) found on any page we checked.",
      "Add schema.org structured data: Organization or LocalBusiness on the home page, Service on service pages, Product on product pages, FAQPage on FAQs.");

    const biz = types.filter((t) => BUSINESS_TYPES.includes(t));
    this.add("geo", "geo.identity", "AI tools can tell who you are", 1.5,
      this.has() && (biz.length ? 1 : 0), "high",
      "AI assistants cannot clearly tell your business name, what you do and where you are.",
      biz.length ? `Business type found: ${biz.join(", ")}.` : "No Organization or LocalBusiness label found.",
      "Add a LocalBusiness (or Organization) label with your name, logo, address, phone, opening hours, service area and social profiles.");

    const robots = this.site.robotsTxt;
    const blocked = robots === null ? [] : AI_BOTS.filter((b) => robotsBlocksAll(robots, b));
    this.add("geo", "geo.ai_allowed", "AI assistants are allowed to read your site", 2,
      robots === null ? null : (1 - blocked.length / AI_BOTS.length) ** 2, "high",
      "Your site blocks some AI assistants, so they cannot learn about you or recommend you.",
      blocked.length ? `robots.txt blocks: ${blocked.join(", ")}.` : "No AI assistants are blocked.",
      'Remove the "Disallow: /" lines for these AI bots in robots.txt unless you have a legal reason to block them.');

    const facts: Record<string, boolean> = {
      phone: this.anyPage((p) => p.phoneText),
      email: this.anyPage((p) => p.emailText),
      "address or area": this.anyPage((p) => p.addressText),
    };
    const missing = Object.keys(facts).filter((k) => !facts[k]);
    this.add("geo", "geo.facts", "Your contact facts are written as plain text", 1.5,
      this.has() && ((3 - missing.length) / 3) ** 2, "medium",
      "Some of your business facts (phone, email, address) are missing or only shown inside pictures, so AI cannot read them.",
      missing.length ? `Not found as text: ${missing.join(", ")}.` : "Phone, email and address found.",
      "Write your phone number, email and address (or service area) as normal text in the footer of every page.");

    this.add("geo", "geo.about", "There is a page about who you are", 1,
      this.has() && (this.anyPage((p) => p.aboutLink || /\/about/i.test(p.url)) ? 1 : 0), "medium",
      "There is no clear \"About us\" page, which AI tools and customers use to judge if you are real and trustworthy.",
      "No About page or link was found.",
      "Add an About page: who you are, how long you have been trading, where you work, qualifications and real photos of your team.");

    const q = sum(this.pages.map((p) => p.questionHeadings));
    const faq = types.includes("FAQPage");
    this.add("geo", "geo.answers", "You answer the questions customers ask", 1,
      this.has() && (faq || q >= 5 ? 1 : q >= 2 ? 0.5 : 0), "medium",
      "Your site does not answer common customer questions, which is what AI assistants look for when recommending a business.",
      `Found ${q} question-style headings${faq ? " and an FAQ label." : " and no FAQ label (FAQPage)."}`,
      'Add an FAQ section with real customer questions ("How much does X cost?", "Do you work in Y?") and short, direct answers. Label it with FAQPage data.');

    const words = this.home?.wordCount ?? 0;
    this.add("geo", "geo.readable_without_js", "Your words load without special software", 1.5,
      this.home ? (words >= 150 ? 1 : (words / 150) * 0.5) : null, "high",
      "Most of your home page text only appears after scripts run, so many AI tools see an almost empty page.",
      `Only ${words} words are present in the page as delivered.${this.browserHome() ? ` After scripts run, a browser shows ${this.browserHome()!.renderedWords} words.` : ""}`,
      "Make sure your main text is part of the page itself (server-rendered), not loaded later by JavaScript.");

    this.add("geo", "geo.llms_txt", "You have a guide file for AI tools", 0.5,
      this.site.llmsTxt === null ? null : this.site.llmsTxt ? 1 : 0, "low",
      "Your site has no short guide file for AI tools (a new standard many sites are adding).",
      "No /llms.txt file found.",
      "Add a plain text file at /llms.txt summarising who you are, what you offer and links to your key pages.");

    this.add("geo", "geo.freshness", "AI tools can see your content is current", 0.5,
      this.has() && (this.anyPage((p) => p.jsonldHasDate || p.timeTags > 0) ? 1 : 0), "low",
      "Nothing on your site shows when it was last updated, so AI tools may treat it as old.",
      "No published or updated dates found.",
      'Show "last updated" dates on articles and service pages and include dateModified in your structured data.');
  }

  // --------------------------------------------------------- CONTENT (110)
  private content() {
    const thin = this.pages
      .map((p, i) => ({ p, min: i === 0 ? 300 : 250 }))
      .filter(({ p, min }) => p.wordCount < min)
      .map(({ p, min }) => ({ url: p.url, note: `Only ${p.wordCount} words (need at least ${min})` }));
    this.add("content", "content.enough_words", "Pages have enough helpful words", 2, this.ratioOk(thin.length), "high",
      "Some pages say too little for customers or Google to understand what you offer.",
      `${thin.length} pages are too thin.`,
      "Explain each service properly: what it is, who it is for, what is included, price guide, how it works, and why choose you.",
      thin);

    const avgs = this.pages.map((p) => p.avgSentenceWords).filter((v) => v > 0);
    const avg = avgs.length ? round1(sum(avgs) / avgs.length) : null;
    this.add("content", "content.easy_reading", "Writing is easy to read", 1.5,
      avg === null ? null : avg <= 20 ? 1 : avg <= 25 ? 0.6 : avg <= 30 ? 0.3 : 0, "medium",
      "Your sentences are long and hard to read quickly.",
      `Your sentences average ${avg} words. Keep them under 20.`,
      "Use short sentences and everyday words. One idea per sentence.");

    const hits = this.pages.flatMap((p) => p.placeholderHits.map((h) => ({ url: p.url, note: `Contains "${h}"` })));
    this.add("content", "content.finished", "No unfinished or placeholder text", 2,
      this.has() && (hits.length ? 0 : 1), "critical",
      "Your site still has unfinished placeholder text, which looks unprofessional.",
      `${hits.length} placeholder phrases found (like "lorem ipsum" or "coming soon").`,
      "Replace every placeholder with real content, or remove the section.", hits);

    const hashes: Record<string, number> = {};
    for (const p of this.pages) if (p.textHash) hashes[p.textHash] = (hashes[p.textHash] ?? 0) + 1;
    const dupes = this.pages.filter((p) => p.textHash && hashes[p.textHash] > 1);
    this.add("content", "content.unique", "Every page has its own words", 1.5, this.ratioOk(dupes.length), "high",
      "Some pages repeat the same words as other pages, so Google treats them as copies.",
      `${dupes.length} pages share the same text as another page.`,
      "Rewrite repeated pages so each one has its own, specific content.",
      dupes.map((p) => ({ url: p.url, note: "Same text as another page" })));

    const walls = this.pages
      .filter((p) => p.wordCount / Math.max(1, p.headings.length) > 300)
      .map((p) => ({ url: p.url, note: "Long stretches of text with no headings" }));
    this.add("content", "content.headings", "Text is broken up with headings", 1, this.ratioOk(walls.length), "low",
      "Some pages are walls of text without headings, so people cannot skim them.",
      `${walls.length} pages need more headings.`,
      "Add a heading every 150-300 words that says what the next part is about.", walls);

    const pa = this.pages.map((p) => p.avgParagraphWords).filter((v) => v > 0);
    const pavg = pa.length ? Math.round(sum(pa) / pa.length) : null;
    this.add("content", "content.paragraphs", "Paragraphs are short", 0.5,
      pavg === null ? null : pavg <= 80 ? 1 : pavg <= 120 ? 0.5 : 0, "low",
      "Your paragraphs are long, which is tiring to read on a phone.",
      `Paragraphs average ${pavg} words. Keep them under 80.`,
      "Split paragraphs into 2-4 sentences each.");

    const year = this.home?.copyrightYear ?? null;
    const now = new Date().getUTCFullYear();
    this.add("content", "content.up_to_date", "Your site looks up to date", 0.5,
      year === null ? null : year >= now - 1 ? 1 : 0, "low",
      "Your site shows an old year, which makes visitors wonder if you are still in business.",
      `Footer shows ${year}; it is now ${now}.`,
      "Update the year in your footer (or make it update automatically) and refresh old news or offers.");
  }

  // ---------------------------------------------------------- IMAGES (80)
  private images() {
    const all = this.pages.flatMap((p) => p.images.map((img, i) => ({ ...img, page: p.url, index: i })));
    const lazyPool = all.filter((i) => i.index >= 3);
    const n = all.length;

    const noAlt = all.filter((i) => i.alt === null);
    this.add("images", "images.descriptions", "Pictures have descriptions", 2,
      n ? (1 - noAlt.length / n) ** 2 : null, "high",
      "Some pictures have no description, so Google cannot understand them and blind visitors miss them.",
      `${noAlt.length} of ${n} pictures have no description (alt text).`,
      'Add a short description to every picture saying what it shows, e.g. "Technician fixing a geyser in a Durban home". Use an empty description only for decoration.',
      noAlt.map((i) => ({ url: i.page, note: `No description: ${fileName(i.src)}` })));

    const noSize = all.filter((i) => !i.hasSize);
    this.add("images", "images.sizes", "Pictures have a set size", 1,
      n ? (1 - noSize.length / n) ** 2 : null, "medium",
      "Some pictures have no set size, which makes the page jump while loading.",
      `${noSize.length} of ${n} pictures have no width and height set.`,
      "Set the width and height on every picture.",
      noSize.slice(0, 30).map((i) => ({ url: i.page, note: `No size: ${fileName(i.src)}` })));

    const notLazy = lazyPool.filter((i) => !i.lazy);
    this.add("images", "images.lazy", "Pictures further down load only when needed", 1,
      lazyPool.length ? (1 - notLazy.length / lazyPool.length) ** 2 : null, "medium",
      "Pictures far down the page load straight away, slowing down what visitors see first.",
      `${notLazy.length} pictures below the top of the page are not lazy-loaded.`,
      'Add loading="lazy" to pictures that are not in the first screen.');

    const raster = all.filter((i) => ["jpg", "jpeg", "png", "gif", "webp", "avif", "bmp"].includes(i.format));
    const old = raster.filter((i) => !["webp", "avif"].includes(i.format));
    this.add("images", "images.modern_format", "Pictures use modern, lighter file types", 1.5,
      raster.length ? (1 - old.length / raster.length) ** 2 : null, "medium",
      "Your pictures use older file types that are much bigger than they need to be.",
      `${old.length} of ${raster.length} pictures are JPG/PNG/GIF instead of WebP or AVIF.`,
      "Convert pictures to WebP (most builders and image plugins can do this automatically). They are usually 25-35% smaller.",
      old.slice(0, 30).map((i) => ({ url: i.page, note: `${i.format.toUpperCase()}: ${fileName(i.src)}` })));

    const sc = ["modern-image-formats", "uses-optimized-images", "uses-responsive-images", "offscreen-images"]
      .map((id) => this.auditScore(id))
      .filter((v): v is number => v !== null);
    this.add("images", "images.google_check", "Google's picture check", 1.5,
      sc.length ? (sum(sc) / sc.length) ** 2 : null, "high",
      "Google found your pictures are too big or not sized for phones.",
      this.auditTitles("images") || "Google flagged picture sizes.",
      "Resize pictures to the size they are shown at, compress them, and serve smaller versions to phones.");

    this.add("images", "images.has_pictures", "Your home page uses real pictures", 0.5,
      this.home ? (this.home.images.length > 0 ? 1 : 0) : null, "low",
      "Your home page has no pictures. Real photos of your work and team build trust.",
      "No pictures found on the home page.",
      "Add real photos of your work, products or team (not only stock photos).");
  }

  // ---------------------------------------------------------- DESIGN (80)
  private design() {
    const noViewport = this.pages
      .filter((p) => !p.viewport.includes("width=device-width"))
      .map((p) => ({ url: p.url, note: "Not set up for phones (no viewport)" }));
    this.add("design", "design.phone_ready", "Your site fits phone screens", 2, this.ratioOk(noViewport.length), "critical",
      "Some pages are not set up for phones, so visitors have to pinch and zoom.",
      `${noViewport.length} pages are not mobile-ready.`,
      'Add <meta name="viewport" content="width=device-width, initial-scale=1"> to every page and use a mobile-friendly theme.',
      noViewport);

    this.add("design", "design.contrast", "Text stands out from its background", 1.5, this.auditScore("color-contrast"), "high",
      "Some text is too faint against its background and hard to read, especially outdoors on a phone.",
      "Google found text with too little colour contrast.",
      "Use darker text on light backgrounds (or the reverse). Avoid grey-on-grey and text over busy photos.");

    const colours = this.home?.colors.length ?? 0;
    this.add("design", "design.colours", "A small, consistent set of colours", 1,
      this.home ? (colours <= 12 ? 1 : colours <= 20 ? 0.6 : 0.3) : null, "low",
      "Your site uses many different colours, which looks less polished and makes your brand harder to recognise.",
      `${colours} different colours found in your home page styles.`,
      "Pick 2-3 brand colours plus a neutral and use them everywhere.");

    const fonts = this.home?.fonts ?? [];
    this.add("design", "design.fonts", "Two or three fonts at most", 1,
      this.home ? (fonts.length <= 3 ? 1 : fonts.length === 4 ? 0.6 : 0.2) : null, "medium",
      "Your site mixes too many fonts, which looks messy and slows loading.",
      `${fonts.length} fonts found: ${fonts.slice(0, 8).join(", ")}.`,
      "Use one font for headings and one for body text.");

    this.add("design", "design.text_size", "Text is big enough on phones", 1, this.auditScore("font-size"), "medium",
      "Some text is too small to read comfortably on a phone.",
      "Google found text smaller than 12px on mobile.",
      "Use at least 16px for body text on phones.");

    const sig = (p: PageFacts) => createHash("md5").update(p.navItems.slice(0, 15).join("|")).digest("hex");
    const homeSig = this.home ? sig(this.home) : null;
    const inner = this.pages.slice(1);
    const diff = inner.filter((p) => sig(p) !== homeSig);
    this.add("design", "design.consistent", "Menu and layout are the same on every page", 1,
      inner.length && this.home?.navItems.length ? (1 - diff.length / inner.length) ** 2 : null, "medium",
      "Your menu changes from page to page, which confuses visitors.",
      `${diff.length} pages have a different menu from the home page.`,
      "Use one shared header and menu across the whole site.",
      diff.map((p) => ({ url: p.url, note: "Different menu" })));

    this.add("design", "design.icon", "Your logo shows in the browser tab", 0.5,
      this.home ? (this.home.favicon ? 1 : 0) : null, "low",
      "Your site has no little logo (favicon) in the browser tab or bookmarks.",
      "No favicon found.",
      "Add a favicon made from your logo.");

    const inline = this.home?.inlineStyleCount ?? 0;
    this.add("design", "design.tidy_code", "Styling is organised, not scattered", 0.5,
      this.home ? (inline <= 30 ? 1 : inline <= 80 ? 0.5 : 0) : null, "low",
      "Styling is scattered through the page, which makes the design inconsistent and hard to update.",
      `${inline} elements on the home page carry their own inline styling.`,
      "Move styling into the theme so every page uses the same styles.");
  }

  // ------------------------------------------------------------ EASE (100)
  private ease() {
    const items = this.home?.navItems.length ?? 0;
    const hasNav = this.home?.hasNav ?? false;
    this.add("ease", "ease.menu", "A clear, simple menu", 2,
      this.home ? (!hasNav ? 0 : items >= 3 && items <= 9 ? 1 : 0.5) : null, "high",
      !hasNav ? "Your home page has no clear menu, so visitors struggle to find their way." : "Your menu has too many or too few items to be easy to use.",
      !hasNav ? "No navigation menu found." : `Your main menu has ${items} links. Aim for 3-9 top-level items.`,
      "Use a simple top menu: Home, Services (with each service underneath), About, Reviews, Contact.");

    const a = this.psi("mobile").scores?.accessibility ?? null;
    this.add("ease", "ease.everyone", "Usable by everyone, including people with disabilities", 2,
      a === null ? null : a >= 95 ? 1 : (a / 95) ** 2, "high",
      "Some people, such as those with poor eyesight, cannot use parts of your site properly.",
      a === null ? "" : `The accessibility score from ${this.src()} is ${a}/100. We require 95 or more.`,
      this.auditTitles("accessibility") || 'Fix the items under "Accessibility" in Google PageSpeed Insights.');

    this.add("ease", "ease.tap", "Buttons are easy to tap on a phone", 1,
      this.auditScore("target-size") ?? this.auditScore("tap-targets"), "medium",
      "Some buttons and links are too small or too close together to tap easily.",
      "Google found tap targets that are too small or too close.",
      "Make buttons at least 48x48 pixels with space between them.");

    const fields = sum(this.pages.map((p) => p.formFields));
    const unl = sum(this.pages.map((p) => p.unlabelledFields));
    this.add("ease", "ease.forms", "Form boxes say what to type", 1,
      fields ? (1 - unl / fields) ** 2 : null, "medium",
      "Some boxes in your forms do not say what to type in them.",
      `${unl} of ${fields} form boxes have no label.`,
      'Give every form box a visible label like "Your phone number". Do not rely on grey placeholder text alone.',
      this.pages.filter((p) => p.unlabelledFields > 0).map((p) => ({ url: p.url, note: `${p.unlabelledFields} unlabelled boxes` })));

    const depth = this.site.depth;
    const keys = Object.keys(depth);
    const deep = keys.filter((k) => depth[k] > 2);
    this.add("ease", "ease.few_clicks", "Important pages are a click or two away", 1,
      keys.length ? (1 - deep.length / keys.length) ** 2 : null, "low",
      "Some pages are buried 3 or more clicks deep.",
      `${deep.length} pages need more than 2 clicks from the home page.`,
      "Link to important pages from the menu or home page.",
      deep.map((u) => ({ url: u, note: `${depth[u]} clicks from the home page` })));

    const nf = this.site.notFoundOk;
    this.add("ease", "ease.lost_visitors", 'Wrong addresses show a helpful "not found" page', 0.5,
      nf === null ? null : nf ? 1 : 0, "low",
      "When someone types a wrong address, your site does not handle it properly.",
      'A made-up address on your site did not return a proper "not found" (404) response.',
      "Set up a friendly 404 page with a search box and links to your main pages, returning a real 404 status.");

    const empty = sum(this.pages.map((p) => p.emptyLinks));
    this.add("ease", "ease.empty_links", "Every link and button has a name", 0.5,
      this.has() && (empty === 0 ? 1 : empty <= 3 ? 0.5 : 0), "medium",
      "Some links have no words at all, so screen readers and Google cannot tell what they do.",
      `${empty} links have no text or label.`,
      'Give icon links a label (aria-label), e.g. "Open menu" or "Facebook page".');

    const big = this.pages.length >= 20 || this.anyPage((p) => p.ecommerce);
    this.add("ease", "ease.search", "Visitors can search your site", 0.5,
      big ? (this.anyPage((p) => p.searchBox) ? 1 : 0) : null, "medium",
      "Your site is large but has no search box.",
      "No search box found.",
      "Add a search box to the header, especially for shops and large sites.");

    const h = this.home;
    const contact =
      !!h &&
      (h.telLinks > 0 || h.mailtoLinks > 0 || h.whatsapp || h.links.some((l) => l.internal && /contact/i.test(`${l.text} ${l.href}`)));
    this.add("ease", "ease.contact_one_click", "Contacting you is one click away", 1,
      h ? (contact ? 1 : 0) : null, "high",
      "Visitors cannot reach you in one click from your home page.",
      "No contact link, phone link, email link or WhatsApp link on the home page.",
      'Put a "Contact us" button and a tap-to-call number in the header of every page.');

    const tested = this.browsed();
    const broken = tested.filter((p) => p.jsErrors.length > 0);
    this.add("ease", "ease.no_errors", "Pages work without script errors", 1,
      tested.length ? 1 - broken.length / tested.length : null, "high",
      "Some of your pages have broken code, so menus, forms or buttons may not work for visitors.",
      broken.length ? `${broken.length} of ${tested.length} pages we opened in a real browser had script errors.` : `No script errors on the ${tested.length} pages we opened in a real browser.`,
      "Ask your developer to open the browser console on these pages and fix the errors. Outdated plugins are a common cause.",
      broken.map((p) => ({ url: p.url, note: p.jsErrors.slice(0, 2).join(" | ") })));
  }

  // ------------------------------------------------------------ TRUST (90)
  private trust() {
    const https = this.site.https;
    this.add("trust", "trust.padlock", "Your site is secure (padlock)", 3,
      this.site.reachable ? (https ? 1 : 0) : null, "critical",
      'Your site is not secure. Browsers warn visitors with "Not secure" and many will leave.',
      "Your site does not load over HTTPS.",
      "Install a free SSL certificate (your host can do this) and send all visitors to the https:// address.");

    const r = this.site.httpRedirectsToHttps;
    this.add("trust", "trust.redirect", "Visitors are always sent to the secure version", 1,
      r === null ? null : r ? 1 : 0, "high",
      'People who type your address without "https" land on an insecure version of your site.',
      "http:// does not redirect to https://.",
      "Ask your host to force HTTPS so every http:// visit is redirected.");

    const hd = this.home?.headers ?? {};
    this.add("trust", "trust.hsts", "Browsers are told to always use the secure version", 1,
      this.home && https ? ("strict-transport-security" in hd ? 1 : 0) : null, "medium",
      "Your site does not tell browsers to always use the secure version.",
      "The Strict-Transport-Security header is missing.",
      "Add the header: Strict-Transport-Security: max-age=31536000; includeSubDomains");

    const csp = (hd["content-security-policy"] ?? "").toLowerCase();
    const want: Record<string, boolean> = {
      "Content-Security-Policy": csp !== "",
      "X-Content-Type-Options": "x-content-type-options" in hd,
      "X-Frame-Options (or frame-ancestors)": "x-frame-options" in hd || csp.includes("frame-ancestors"),
      "Referrer-Policy": "referrer-policy" in hd,
    };
    const missing = Object.keys(want).filter((k) => !want[k]);
    this.add("trust", "trust.headers", "Basic protection against attacks is switched on", 1.5,
      this.home ? ((4 - missing.length) / 4) ** 2 : null, "medium",
      "Some basic protection settings that stop common attacks are switched off.",
      missing.length ? `Missing security headers: ${missing.join(", ")}.` : "All basic security headers present.",
      "Ask your host or developer to add these security headers. Most hosting panels and security plugins can switch them on.");

    const loaded = this.browsed();
    const failed = loaded.flatMap((p) => p.failedFiles.map((f) => ({ url: p.url, note: `${f.url} answered ${f.status}` })));
    this.add("trust", "trust.files_load", "Your pictures and files all load", 0.5,
      loaded.length ? (failed.length === 0 ? 1 : failed.length <= 2 ? 0.5 : 0) : null, "medium",
      "Some pictures or files on your pages are missing, which looks neglected to visitors.",
      failed.length ? `${failed.length} of your own files failed to load in a real browser.` : "All of your own files loaded in a real browser.",
      "Upload the missing files again or remove the references to them. Check after moving or renaming pages.",
      failed.slice(0, 50));

    const mixed = this.pages.flatMap((p) => p.mixedContent.map((m) => ({ url: p.url, note: `Loads insecure file ${m}` })));
    this.add("trust", "trust.mixed", "Secure pages only load secure files", 1,
      this.pages.length && https ? (mixed.length ? 0 : 1) : null, "high",
      "Some secure pages pull in insecure files, which can break the padlock.",
      `${mixed.length} insecure (http://) files found on secure pages.`,
      "Change every http:// link to pictures, scripts and styles to https://.", mixed);

    this.add("trust", "trust.privacy", "You have a privacy policy", 1,
      this.has() && (this.anyPage((p) => p.privacyLink) ? 1 : 0), "high",
      "There is no privacy policy. Privacy laws (such as POPIA and GDPR) require one if you collect any details.",
      "No privacy policy link found.",
      "Publish a privacy policy that explains what details you collect and why, and link it in your footer.");

    this.add("trust", "trust.contact_shown", "Your phone or email is shown on the home page", 1,
      this.home ? (this.home.phoneText || this.home.emailText ? 1 : 0) : null, "high",
      "Your home page does not show a phone number or email, which makes you look less trustworthy.",
      "No phone number or email address found on the home page.",
      "Show your phone number and email in the header or footer of every page.");

    const bp = this.psi("mobile").scores?.bestPractices ?? null;
    this.add("trust", "trust.google_check", "Google's safety and quality check", 1,
      bp === null ? null : bp >= 95 ? 1 : (bp / 95) ** 2, "medium",
      "Google found quality or safety problems on your home page.",
      bp === null ? "" : `The best-practice score from ${this.src()} is ${bp}/100. We require 95 or more.`,
      this.auditTitles("best-practices") || 'Fix the items under "Best Practices" in Google PageSpeed Insights.');

    const gen = this.home?.generator ?? "";
    this.add("trust", "trust.hidden_version", "Your site does not reveal its software version", 0.5,
      this.home ? (/\d+\.\d+/.test(gen) ? 0 : 1) : null, "low",
      "Your site tells anyone which software version it runs, which helps hackers target it.",
      `Your page announces: "${gen}".`,
      "Hide the generator tag and keep your website software and plugins updated.");

    const flags = this.hackSignals();
    this.add("trust", "trust.clean", "No signs of hacking or spam", 2,
      this.has() && (flags.length ? 0 : 1), "critical",
      "We found signs that your site may have been hacked or filled with spam.",
      `${flags.length} warning signs found.`,
      "Contact your web developer or host immediately: change all passwords, update all software, and restore a clean backup.",
      flags);
  }

  // -------------------------------------------------------- BUSINESS (100)
  private business() {
    const h = this.home;
    const listed = !!h && (h.servicesLink || h.navItems.some((t) => /service|what we do|solutions|products|shop/i.test(t)));
    this.add("business", "business.services_listed", "Your services are clearly listed", 2,
      h ? (listed ? 1 : 0) : null, "high",
      "Visitors cannot quickly see what services or products you offer.",
      "No Services/Products page or menu item found.",
      "Add a Services (or Shop) page in the menu that lists everything you offer, each linking to its own page.");

    const deepPages = this.pages
      .slice(1)
      .filter((p) => p.wordCount >= 250 && !/\/(contact|about|privacy|terms|cart|checkout|login)/i.test(p.url)).length;
    this.add("business", "business.service_pages", "Each service has its own detailed page", 1.5,
      this.has() && (deepPages >= 3 ? 1 : deepPages === 2 ? 0.6 : deepPages === 1 ? 0.3 : 0), "medium",
      "Your services do not each have their own detailed page, so you miss customers searching for a specific service.",
      `Found ${deepPages} detailed service or product pages.`,
      'Create one page per service: what it is, who it is for, price guide, process, photos, reviews and a clear "Get a quote" button.');

    const cta = h?.ctaTexts ?? [];
    this.add("business", "business.call_to_action", "Your home page tells visitors what to do next", 2,
      h ? (cta.length >= 2 ? 1 : cta.length === 1 ? 0.6 : 0) : null, "high",
      "Your home page does not clearly ask visitors to call, book, buy or ask for a quote.",
      cta.length ? `Found: "${cta.slice(0, 5).join('", "')}".` : "No call-to-action buttons found.",
      'Add a clear button near the top ("Get a free quote", "Book now", "Shop now") and repeat it lower down.');

    const ways: Record<string, boolean> = {
      "tap-to-call": this.anyPage((p) => p.telLinks > 0),
      "email or form": this.anyPage((p) => p.mailtoLinks > 0 || p.forms > 0),
      WhatsApp: this.anyPage((p) => p.whatsapp),
    };
    const have = Object.values(ways).filter(Boolean).length;
    this.add("business", "business.contact_ways", "Customers can reach you in more than one way", 1.5,
      this.has() && Math.min(1, have / 2), "high",
      "Customers have only limited ways to reach you.",
      `Missing: ${Object.keys(ways).filter((k) => !ways[k]).join(", ") || "nothing"}.`,
      "Offer at least two: a tap-to-call number, a short enquiry form, and a WhatsApp button.");

    this.add("business", "business.enquiry_form", "There is a form to ask for a quote or booking", 1,
      this.has() && (this.anyPage((p) => p.forms > 0 && p.formFields >= 2) ? 1 : 0), "medium",
      "There is no simple form for customers to send an enquiry, quote request or booking.",
      "No enquiry form found.",
      "Add a short form (name, phone, what they need) on your Contact page and service pages.");

    this.add("business", "business.reviews", "You show reviews or testimonials", 1,
      this.has() && (this.anyPage((p) => p.testimonials) ? 1 : 0), "medium",
      "Your site does not show reviews from happy customers, which is one of the biggest reasons people buy.",
      "No reviews or testimonials found.",
      "Show real customer reviews (with names and photos if allowed) and link to your Google reviews.");

    this.add("business", "business.social", "Links to your social media", 0.5,
      this.has() && (this.anyPage((p) => p.social.length > 0) ? 1 : 0), "low",
      "Your site does not link to your social media pages.",
      "No social media links found.",
      "Link to the social media pages you keep up to date.");

    const types = this.allTypes();
    const local = types.some((t) => ["LocalBusiness", "PostalAddress", "OpeningHoursSpecification", "GeoCoordinates"].includes(t));
    this.add("business", "business.local", "Your location and opening hours are clear", 1,
      this.has() && (local || this.anyPage((p) => p.addressText) ? 1 : 0), "medium",
      "Customers and Google cannot see where you are or when you are open.",
      "No address, service area or opening hours found.",
      "Show your address or service area and opening hours, and add them to your LocalBusiness label and Google Business Profile.");

    this.add("business", "business.measure", "You can see how many people visit", 0.5,
      this.has() && (this.anyPage((p) => p.analytics) ? 1 : 0), "medium",
      "You are not measuring your visitors, so you cannot tell what is working.",
      "No visitor statistics tool (e.g. Google Analytics) found.",
      "Add Google Analytics (or a privacy-friendly alternative) to see where visitors come from and what they do.");

    const shop = this.anyPage((p) => p.ecommerce);
    const prod = types.includes("Product") && (types.includes("Offer") || types.includes("AggregateOffer"));
    this.add("business", "business.shop_products", "Products show price and stock to Google", 1.5,
      shop ? (prod ? 1 : 0) : null, "high",
      "Your products do not tell Google their price and stock, so they will not show with prices in search.",
      "Shop detected, but no Product + Offer labels found.",
      "Add Product structured data with price, currency, availability and reviews to every product page.");
  }

  // ----------------------------------------------------------- FUTURE (50)
  private future() {
    const v = this.site.httpVersion;
    this.add("future", "future.fast_connection", "Uses the modern, faster web connection", 1,
      v === null ? null : Number(v) >= 2 ? 1 : 0, "medium",
      "Your server uses an old, slower way of sending your site.",
      `Your server uses HTTP/${v}.`,
      "Ask your host to enable HTTP/2 or HTTP/3.");

    this.add("future", "future.app_ready", "Can be saved to a phone like an app", 0.5,
      this.home ? (this.home.manifest ? 1 : 0) : null, "low",
      "Your site cannot be added to a phone home screen like an app.",
      "No web app manifest found.",
      "Add a web app manifest with your name, colours and icon.");

    const imgs = this.pages.flatMap((p) => p.images);
    const set = imgs.filter((i) => i.srcset).length;
    this.add("future", "future.responsive_images", "Pictures adapt to each screen size", 1,
      imgs.length ? (set / imgs.length) ** 2 : null, "low",
      "Phones download the same big pictures as computers.",
      `${set} of ${imgs.length} pictures offer different sizes for different screens.`,
      "Use responsive images (srcset) so phones get smaller files.");

    const l = this.home?.landmarks;
    const have = l ? Object.values(l).filter(Boolean).length : 0;
    this.add("future", "future.structure", "Page is built in clear sections", 1,
      l ? (have / 3) ** 2 : null, "low",
      "Your page is not built in clear sections, which screen readers and AI tools rely on.",
      `Missing: ${l ? Object.entries(l).filter(([, x]) => !x).map(([k]) => k).join(", ") || "nothing" : "nothing"}.`,
      "Use <header>, <main> and <footer> sections in your theme.");

    const old = sum(this.pages.map((p) => p.deprecatedTags));
    this.add("future", "future.no_old_tech", "No outdated technology", 1,
      this.has() && (old === 0 ? 1 : 0), "medium",
      "Your site still uses outdated building blocks that modern browsers are dropping.",
      `${old} outdated elements found (such as <font>, <center>, <marquee> or Flash).`,
      "Rebuild those parts with a modern theme.");

    // Pages nested past Chromium's limit are not parsed at all (see html-depth.ts), so they
    // are missing from every other check: this one names them.
    const served = this.site.pages.filter((p) => p.status === 200 && (p.isHtml || p.nesting > MAX_NESTING));
    const deep = served.filter((p) => p.nesting > MAX_NESTING);
    this.add("future", "future.sound_structure", "Pages are built so browsers can read them", 1,
      served.length ? (deep.length ? 0 : 1) : null, "high",
      "Some pages are built in a broken way: browsers may show them wrongly, and we could not check them.",
      `${deep.length} page(s) have code nested more than ${MAX_NESTING} levels deep. Browsers stop at ${MAX_NESTING} and rearrange the rest, so the page may not look as intended. These pages were left out of every other check.`,
      "This usually comes from tags that are opened but never closed, often from a broken plugin or copied code. Ask your web developer to repair the page's HTML.",
      deep.slice(0, 25).map((p) => ({ url: p.url, note: `more than ${MAX_NESTING} levels deep` })));

    const mp = this.psi("mobile").scores?.performance ?? null;
    const dp = this.psi("desktop").scores?.performance ?? null;
    const gap = mp !== null && dp !== null ? dp - mp : null;
    this.add("future", "future.mobile_equal", "Phones get as good an experience as computers", 0.5,
      gap === null ? null : gap <= 15 ? 1 : gap <= 30 ? 0.5 : 0, "low",
      "Your site works much worse on phones than on computers.",
      `Computer speed ${dp}/100 vs phone speed ${mp}/100.`,
      "Design and test for phones first.");

    const hasLd = this.anyPage((p) => p.jsonldTypes.length > 0 || p.jsonldInvalid > 0);
    const inv = sum(this.pages.map((p) => p.jsonldInvalid));
    this.add("future", "future.labels_valid", "Business labels have no mistakes", 0.5,
      hasLd ? (inv === 0 ? 1 : 0) : null, "low",
      "Some of your hidden business labels are broken and are ignored.",
      `${inv} structured data blocks could not be read.`,
      "Test your pages in Google's Rich Results Test and fix the errors.");

    this.add("future", "future.dark_mode", "Supports dark mode", 0.25,
      this.home ? (this.home.prefersDark ? 1 : 0) : null, "low",
      "Your site does not adapt for people who use dark mode.",
      "No dark mode styles found.",
      "Add dark mode styles (prefers-color-scheme) to your theme.");
  }

  private hackSignals(): PageNote[] {
    const flags: PageNote[] = [];
    for (const p of this.pages) {
      for (const w of p.spamHits) flags.push({ url: p.url, note: `Contains spam words "${w}"` });
      if (p.hiddenLinks > 3) flags.push({ url: p.url, note: `${p.hiddenLinks} hidden links (often injected spam)` });
      for (const h of p.scriptHosts) {
        if (SUSPICIOUS_HOST.test(h)) flags.push({ url: p.url, note: `Loads a script from a suspicious site: ${h}` });
      }
    }
    return flags;
  }
}

export { SUSPICIOUS_HOST };
