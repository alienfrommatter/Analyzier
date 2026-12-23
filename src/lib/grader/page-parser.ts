/**
 * Turns one fetched HTML page into plain facts the checks can score.
 *
 * Called by: crawler.ts (every crawled page), watch-service.ts (watched pages).
 * Security: cheerio parses HTML into a tree only; nothing is executed and no
 * further network requests are made. Page size is capped (MAX_BYTES).
 */
import * as cheerio from "cheerio";
import { MAX_NESTING, nestingDepth } from "./html-depth";
import type { AnyNode, Element } from "domhandler";
import { createHash } from "node:crypto";
import type { FetchResult, ImageFact, LinkFact, PageFacts } from "./types";

const MAX_BYTES = 3_000_000;
const PLACEHOLDERS = ["lorem ipsum", "coming soon", "sample page", "hello world!", "just another wordpress site", "your title here", "insert text here", "under construction"];
const SPAM_WORDS = ["hacked by", "viagra", "cialis", "online casino", "casino bonus", "payday loan", "replica watches", "porn", "free bitcoin", "crypto doubler"];
const CTA_WORDS = ["contact", "call", "book", "quote", "buy", "order", "get started", "enquire", "inquire", "shop", "add to cart", "sign up", "subscribe", "request", "schedule", "whatsapp", "talk to"];
const SOCIAL_HOSTS = ["facebook.com", "instagram.com", "linkedin.com", "x.com", "twitter.com", "youtube.com", "tiktok.com", "pinterest.com"];
const ANALYTICS_HINTS = ["googletagmanager.com", "google-analytics.com", "gtag(", "plausible.io", "matomo", "clarity.ms", "fathom", "hotjar"];
const VAGUE = new Set(["click here", "here", "read more", "more", "learn more", "link"]);

const squash = (s: string) => s.replace(/\s+/gu, " ").trim();
const containsAny = (hay: string, needles: string[]) => needles.some((n) => hay.includes(n));
const unique = <T>(a: T[]) => [...new Set(a)];

/** Resolves a link against the page address. Non-http schemes are returned unchanged. */
export function absolute(base: string, href: string): string {
  const h = href.trim();
  if (h === "" || /^[a-z][a-z0-9+.-]*:/i.test(h)) return h;
  try {
    return new URL(h, base).toString();
  } catch {
    return h;
  }
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function emptyFacts(fetch: Partial<FetchResult> & { url?: string }): PageFacts {
  return {
    url: fetch.finalUrl || fetch.url || "",
    status: fetch.status ?? 0,
    ttfbMs: fetch.ttfbMs ?? null,
    loadMs: fetch.loadMs ?? null,
    bytes: (fetch.body ?? "").length,
    headers: fetch.headers ?? {},
    isHtml: false,
    title: "", metaDescription: "", robotsMeta: "", viewport: "", themeColor: "", generator: "", canonical: "",
    favicon: false, manifest: false, lang: "", og: { title: "", description: "", image: "" },
    headings: [], h1: [], questionHeadings: 0, jsonldTypes: [], jsonldInvalid: 0, jsonldHasDate: false,
    scriptHosts: [], analytics: false, inlineStyleCount: 0, colors: [], fonts: [], prefersDark: false,
    mixedContent: [], iframeHosts: [], hiddenLinks: 0, images: [], links: [], telLinks: 0, mailtoLinks: 0,
    whatsapp: false, social: [], ctaTexts: [], vagueLinks: 0, emptyLinks: 0, privacyLink: false,
    aboutLink: false, servicesLink: false, hasNav: false, navItems: [], forms: 0, formFields: 0,
    unlabelledFields: 0, searchBox: false, landmarks: { main: false, header: false, footer: false },
    deprecatedTags: 0, timeTags: 0, wordCount: 0, avgSentenceWords: 0, avgParagraphWords: 0,
    textHash: null, textSample: "", placeholderHits: [], spamHits: [], testimonials: false,
    addressText: false, phoneText: false, emailText: false, copyrightYear: null, ecommerce: false,
    nesting: 0,
  };
}

function collectTypes(node: unknown, out: string[]) {
  if (Array.isArray(node)) {
    for (const n of node) collectTypes(n, out);
  } else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === "@type") {
        if (Array.isArray(v)) out.push(...v.map(String));
        else out.push(String(v));
      } else collectTypes(v, out);
    }
  }
}

export function parsePage(fetch: FetchResult): PageFacts {
  const html = (fetch.body ?? "").slice(0, MAX_BYTES);
  const page = emptyFacts({ ...fetch, body: html });
  if (html.trim() === "") return page;
  // Too deep for the parsers to handle safely (and past what browsers will nest): the
  // future.sound_structure check reports it instead.
  page.nesting = nestingDepth(html);
  if (page.nesting > MAX_NESTING) return page;

  const url = page.url;
  const host = hostOf(url);
  const isHttps = url.toLowerCase().startsWith("https://");
  const $ = cheerio.load(html);
  const text = (el: cheerio.Cheerio<AnyNode>) => squash(el.text());
  const meta = (name: string) =>
    squash($("meta[name]").filter((_, e) => ($(e).attr("name") ?? "").toLowerCase() === name).first().attr("content") ?? "");
  const metaProp = (p: string) => squash($(`meta[property="${p}"]`).first().attr("content") ?? "");
  const relLink = (test: (rel: string) => boolean) =>
    $("link[rel]").filter((_, e) => test(($(e).attr("rel") ?? "").toLowerCase())).first();

  page.isHtml = true;
  page.title = text($("title").first());
  page.metaDescription = meta("description");
  page.robotsMeta = meta("robots").toLowerCase();
  page.viewport = meta("viewport");
  page.themeColor = meta("theme-color");
  page.generator = meta("generator");
  page.canonical = (relLink((r) => r === "canonical").attr("href") ?? "").trim();
  page.favicon = (relLink((r) => r.includes("icon")).attr("href") ?? "") !== "";
  page.manifest = (relLink((r) => r === "manifest").attr("href") ?? "") !== "";
  page.lang = ($("html").attr("lang") ?? "").trim();
  page.og = { title: metaProp("og:title"), description: metaProp("og:description"), image: metaProp("og:image") };

  // Headings, in page order.
  page.headings = $("h1, h2, h3, h4, h5, h6")
    .toArray()
    .map((h) => ({ level: Number((h as Element).tagName.slice(1)), text: squash($(h).text()) }));
  page.h1 = page.headings.filter((h) => h.level === 1).map((h) => h.text);
  page.questionHeadings = page.headings.filter(
    (h) => h.text.endsWith("?") || /^(how|what|why|when|where|who|which|can|do|does|is|are)\b/i.test(h.text),
  ).length;

  // Structured data (JSON-LD).
  const types: string[] = [];
  const jsonld: unknown[] = [];
  $('script[type="application/ld+json"]').each((_, s) => {
    try {
      const data = JSON.parse($(s).text().trim());
      if (data && typeof data === "object") {
        jsonld.push(data);
        collectTypes(data, types);
      } else page.jsonldInvalid++;
    } catch {
      page.jsonldInvalid++;
    }
  });
  page.jsonldTypes = unique(types);
  page.jsonldHasDate = /"date(Modified|Published)"/.test(JSON.stringify(jsonld));

  // Scripts and analytics.
  let allScript = "";
  const scriptHosts: string[] = [];
  $("script").each((_, s) => {
    const src = $(s).attr("src") ?? "";
    if (src) {
      const h = hostOf(absolute(url, src));
      if (h && h !== host) scriptHosts.push(h);
    }
    allScript += `${src} ${$(s).text().slice(0, 5000)} `;
  });
  page.scriptHosts = unique(scriptHosts);
  page.analytics = containsAny(allScript.toLowerCase(), ANALYTICS_HINTS);

  // Styling: colours and fonts.
  let css = $("style").toArray().map((s) => $(s).text()).join("\n");
  const styled = $("[style]");
  styled.each((_, e) => {
    css += `${$(e).attr("style")};\n`;
  });
  page.inlineStyleCount = styled.length;
  page.colors = unique((css.match(/#(?:[0-9a-f]{6}|[0-9a-f]{3})\b|rgba?\([^)]+\)/gi) ?? []).map((c) => c.toLowerCase()));
  const fonts = [...css.matchAll(/font-family\s*:\s*([^;}{]+)/gi)].map((m) => m[1].split(",")[0].trim().replace(/^['"\s]+|['"\s]+$/g, "").toLowerCase());
  $('link[href*="fonts.googleapis.com"]').each((_, l) => {
    for (const m of ($(l).attr("href") ?? "").matchAll(/family=([^&:]+)/g)) {
      try {
        fonts.push(decodeURIComponent(m[1]).replace(/\+/g, " ").toLowerCase());
      } catch {
        /* malformed font name: ignore */
      }
    }
  });
  page.fonts = unique(fonts.filter((f) => f !== "" && f !== "inherit" && f !== "initial" && !f.startsWith("var(")));
  page.prefersDark = css.includes("prefers-color-scheme");

  // Insecure files on a secure page.
  if (isHttps) {
    const mixed: string[] = [];
    $('img[src], script[src], link[rel="stylesheet"][href], iframe[src], source[src]').each((_, e) => {
      const ref = $(e).attr("src") || $(e).attr("href") || "";
      if (ref.toLowerCase().startsWith("http://")) mixed.push(ref);
    });
    page.mixedContent = unique(mixed).slice(0, 20);
  }
  page.iframeHosts = unique(
    $("iframe[src]").toArray().map((f) => hostOf(absolute(url, $(f).attr("src") ?? ""))).filter((h) => h && h !== host),
  );
  page.hiddenLinks = $("[style]")
    .filter((_, e) => /display:none|visibility:hidden/i.test(($(e).attr("style") ?? "").replace(/\s/g, "")))
    .find("a[href]").length;

  // Pictures.
  page.images = $("img")
    .toArray()
    .map((img): ImageFact => {
      const $i = $(img);
      const src = $i.attr("src") || $i.attr("data-src") || "";
      let path = src;
      try {
        path = new URL(src, url).pathname;
      } catch {
        /* keep raw */
      }
      const ext = (path.match(/\.([a-z0-9]+)$/i)?.[1] ?? "").toLowerCase();
      return {
        src: absolute(url, src),
        alt: $i.attr("alt") === undefined ? null : ($i.attr("alt") ?? "").trim(),
        hasSize: $i.attr("width") !== undefined && $i.attr("height") !== undefined,
        lazy: ($i.attr("loading") ?? "").toLowerCase() === "lazy" || $i.attr("data-src") !== undefined,
        srcset: $i.attr("srcset") !== undefined || $i.parent().is("picture"),
        format: ext,
      };
    });

  // Links.
  const links: LinkFact[] = [];
  const social: string[] = [];
  const bare = (h: string) => h.replace(/^www\./, "");
  $("a[href]").each((_, a) => {
    const $a = $(a);
    const href = ($a.attr("href") ?? "").trim();
    let t = squash($a.text());
    if (t === "") t = ($a.attr("aria-label") || $a.attr("title") || "").trim();
    const lh = href.toLowerCase();
    const lt = t.toLowerCase();
    if (lh.startsWith("tel:")) return void page.telLinks++;
    if (lh.startsWith("mailto:")) return void page.mailtoLinks++;
    if (lh.includes("wa.me") || lh.includes("whatsapp.com")) page.whatsapp = true;
    if (href === "" || href.startsWith("#") || lh.startsWith("javascript:")) return;
    const abs = absolute(url, href);
    const linkHost = hostOf(abs);
    const internal = linkHost !== "" && bare(linkHost) === bare(host);
    for (const sh of SOCIAL_HOSTS) if (linkHost.endsWith(sh)) social.push(sh);
    if (t === "" && $a.find("img").length === 0) page.emptyLinks++;
    if (VAGUE.has(lt)) page.vagueLinks++;
    if (lt.includes("privacy") || lh.includes("privacy")) page.privacyLink = true;
    if (/\babout\b|who we are|our story/.test(lt) || lh.includes("/about")) page.aboutLink = true;
    if (/\bservices?\b|what we do|solutions/.test(lt) || lh.includes("/services")) page.servicesLink = true;
    links.push({ href: abs, text: t, internal });
  });
  page.links = links;
  page.social = unique(social);
  const cta: string[] = [];
  $('a[href], button, input[type="submit"]').each((_, c) => {
    const t = (squash($(c).text()) || ($(c).attr("value") ?? "")).toLowerCase();
    if (t !== "" && t.length < 40 && containsAny(t, CTA_WORDS)) cta.push(t);
  });
  page.ctaTexts = unique(cta);

  // Menu.
  const nav = $('nav, [role="navigation"], header ul').first();
  page.hasNav = nav.length > 0;
  page.navItems = unique(nav.find("a").toArray().map((a) => squash($(a).text())).filter(Boolean));

  // Forms.
  const fields = $('form input:not([type="hidden"]):not([type="submit"]):not([type="button"]), form textarea, form select');
  page.forms = $("form").length;
  page.formFields = fields.length;
  page.unlabelledFields = fields.filter((_, f) => {
    const $f = $(f);
    const id = ($f.attr("id") ?? "").replace(/"/g, "");
    const labelled =
      (id !== "" && $(`label[for="${id}"]`).length > 0) ||
      $f.attr("aria-label") !== undefined ||
      $f.attr("aria-labelledby") !== undefined ||
      $f.parent().is("label");
    return !labelled;
  }).length;
  page.searchBox =
    $('input[type="search"], input[name="s"], input[name="q"]').length > 0 ||
    $("form[action]").filter((_, f) => ($(f).attr("action") ?? "").toLowerCase().includes("search")).length > 0;
  page.landmarks = {
    main: $('main, [role="main"]').length > 0,
    header: $("header").length > 0,
    footer: $("footer").length > 0,
  };
  page.deprecatedTags = $("font, center, marquee, blink, frameset").length + $('embed[src*=".swf"]').length;
  page.timeTags = $("time").length;

  // Words.
  const paraWords = $("p")
    .toArray()
    .map((p) => squash($(p).text()).split(" ").filter((w) => /\p{L}/u.test(w)).length)
    .filter((n) => n > 0);
  $("script, style, noscript, template, svg").remove();
  const bodyText = squash($("body").length ? $("body").text() : $.root().text());
  const lower = bodyText.toLowerCase();
  const words = bodyText.split(/\s+/u).filter(Boolean);
  const sentences = bodyText.split(/(?<=[.!?])\s+/u).filter(Boolean);
  page.wordCount = words.length;
  page.avgSentenceWords = sentences.length ? Math.round((words.length / sentences.length) * 10) / 10 : 0;
  page.avgParagraphWords = paraWords.length ? Math.round((paraWords.reduce((a, b) => a + b, 0) / paraWords.length) * 10) / 10 : 0;
  page.textHash = words.length ? createHash("md5").update(words.slice(0, 400).join(" ")).digest("hex") : null;
  page.textSample = bodyText.slice(0, 4000);
  page.placeholderHits = PLACEHOLDERS.filter((w) => lower.includes(w));
  page.spamHits = SPAM_WORDS.filter((w) => lower.includes(w));
  page.testimonials =
    /testimonial|what our (clients|customers) say|\breviews?\b|★|rated \d/u.test(lower) ||
    page.jsonldTypes.includes("Review") ||
    page.jsonldTypes.includes("AggregateRating");
  page.addressText =
    /\b\d{1,5}\s{1,5}[a-z]{1,40}\s{1,5}(street|st|road|rd|avenue|ave|drive|dr|lane|ln|boulevard|blvd|way)\b|\bp\.?o\.? box\b/i.test(bodyText) ||
    page.jsonldTypes.includes("PostalAddress");
  page.phoneText = page.telLinks > 0 || /(\+?\d[\d\s().-]{8,}\d)/.test(bodyText);
  // Bounded lengths: unbounded runs made this pattern quadratic on long words (a 1 MB page
  // took minutes). It only runs when there is an "@" at all.
  page.emailText = page.mailtoLinks > 0 || (bodyText.includes("@") && /[a-z0-9._%+-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){0,8}\.[a-z]{2,24}\b/i.test(bodyText));
  const years = [...bodyText.matchAll(/(?:©|copyright)\s*(?:\d{4}\s*[-–]\s*)?(\d{4})/giu)].map((m) => Number(m[1]));
  page.copyrightYear = years.length ? Math.max(...years) : null;
  page.ecommerce =
    page.jsonldTypes.includes("Product") || page.jsonldTypes.includes("Offer") || /add to (cart|basket)|checkout/i.test(lower);

  return page;
}
