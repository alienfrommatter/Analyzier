/**
 * Shared shapes for the grading pipeline:
 *   fetch (FetchResult) -> parse (PageFacts) -> crawl (SiteData)
 *   -> grade (Report) -> present (presenter.ts)
 */
import type { Check } from "./check";

/** One HTTP fetch, as the crawler records it. */
export interface FetchResult {
  url: string;
  finalUrl: string;
  /** 0 when the request failed (DNS, timeout, blocked address...). */
  status: number;
  ttfbMs: number | null;
  loadMs: number | null;
  /** Lower-cased header names. */
  headers: Record<string, string>;
  body: string;
  error: string | null;
}

export interface ImageFact {
  src: string;
  /** null when the alt attribute is missing (empty string is valid "decorative"). */
  alt: string | null;
  hasSize: boolean;
  lazy: boolean;
  srcset: boolean;
  format: string;
}

export interface LinkFact {
  href: string;
  text: string;
  internal: boolean;
}

export interface PageFacts {
  url: string;
  status: number;
  ttfbMs: number | null;
  loadMs: number | null;
  bytes: number;
  headers: Record<string, string>;
  isHtml: boolean;
  title: string;
  metaDescription: string;
  robotsMeta: string;
  viewport: string;
  themeColor: string;
  generator: string;
  canonical: string;
  favicon: boolean;
  manifest: boolean;
  lang: string;
  og: { title: string; description: string; image: string };
  headings: { level: number; text: string }[];
  h1: string[];
  questionHeadings: number;
  jsonldTypes: string[];
  jsonldInvalid: number;
  jsonldHasDate: boolean;
  scriptHosts: string[];
  analytics: boolean;
  inlineStyleCount: number;
  colors: string[];
  fonts: string[];
  prefersDark: boolean;
  mixedContent: string[];
  iframeHosts: string[];
  hiddenLinks: number;
  images: ImageFact[];
  links: LinkFact[];
  telLinks: number;
  mailtoLinks: number;
  whatsapp: boolean;
  social: string[];
  ctaTexts: string[];
  vagueLinks: number;
  emptyLinks: number;
  privacyLink: boolean;
  aboutLink: boolean;
  servicesLink: boolean;
  hasNav: boolean;
  navItems: string[];
  forms: number;
  formFields: number;
  unlabelledFields: number;
  searchBox: boolean;
  landmarks: { main: boolean; header: boolean; footer: boolean };
  deprecatedTags: number;
  timeTags: number;
  wordCount: number;
  avgSentenceWords: number;
  avgParagraphWords: number;
  textHash: string | null;
  textSample: string;
  placeholderHits: string[];
  spamHits: string[];
  testimonials: boolean;
  addressText: boolean;
  phoneText: boolean;
  emailText: boolean;
  copyrightYear: number | null;
  ecommerce: boolean;
}

/** Google PageSpeed Insights, normalised. */
export interface PsiResult {
  scores: {
    performance: number | null;
    accessibility: number | null;
    bestPractices: number | null;
    seo: number | null;
  };
  metrics: { fcpMs?: number; lcpMs?: number; cls?: number; tbtMs?: number; siMs?: number };
  audits: Record<string, { score: number | null; title: string; category: string; display: string }>;
  opportunities: { id: string; title: string; savingsMs: number }[];
  totalBytes: number | null;
  field: Record<string, unknown> | null;
}

export interface PageSpeedRun {
  mobile?: PsiResult;
  desktop?: PsiResult;
  error?: string;
}

/** Everything the crawler learned about a site. */
export interface SiteData {
  url: string;
  host: string;
  reachable: boolean;
  https: boolean;
  /** null when unknown (could not test). */
  httpRedirectsToHttps: boolean | null;
  pages: PageFacts[];
  /** key -> clicks from the home page */
  depth: Record<string, number>;
  brokenLinks: { url: string; status: number; foundOn: string }[];
  /** "" = no robots.txt (404), null = could not tell. */
  robotsTxt: string | null;
  sitemap: boolean | null;
  llmsTxt: boolean | null;
  notFoundOk: boolean | null;
  /** "1.1", "2", "3" or null (negotiated with the server over TLS ALPN). */
  httpVersion: string | null;
  pagespeed: PageSpeedRun | null;
  error: string | null;
}

export interface AreaScore {
  label: string;
  question: string;
  max: number;
  points: number | null;
  percent: number | null;
}

export interface GoogleSummary {
  scores: {
    speed: number | null;
    everyone_can_use_it: number | null;
    safe_and_well_built: number | null;
    found_on_google: number | null;
  };
  timings: {
    first_thing_appears_s: number | null;
    main_content_appears_s: number | null;
    page_jumps_score: number | null;
    frozen_while_loading_ms: number | null;
    fully_shown_s: number | null;
  };
  real_visitors: Record<string, unknown> | null;
}

export type GradeLetter = "SSS" | "SS" | "S" | "A" | "B" | "C" | "D" | "E" | "F";

/** Full internal report (stored). The presenter decides what a client sees. */
export interface Report {
  version: number;
  rules_version: string;
  url: string;
  scanned_at: string;
  reachable: boolean;
  points: number;
  max_points: number;
  raw_grade: GradeLetter;
  grade: GradeLetter;
  grade_meaning: string;
  caps: { max: GradeLetter; reason: string }[];
  flagged_hacked: boolean;
  areas: Record<string, AreaScore>;
  counts: Record<"critical" | "high" | "medium" | "low" | "pass" | "not_measured", number>;
  checks: Check[];
  pages_checked: { url: string; status: number; load_ms: number | null }[];
  google: {
    measured: boolean;
    mobile: GoogleSummary | null;
    desktop: GoogleSummary | null;
    error: string | null;
  };
  error?: string;
}
