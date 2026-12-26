/**
 * Turns crawled site facts into the full (internal) report: points per area,
 * grade with caps, every check sorted most damaging first, Google summary.
 *
 * Called by: scan-service.ts. The presenter decides what a client may see.
 */
import { AREAS, Checks } from "./checks";
import type { Check } from "./check";
import { applyCaps, fromPoints, MAX_POINTS, MEANING } from "./grade";
import type { AreaScore, GoogleSummary, PsiResult, Report, SiteData } from "./types";

export const REPORT_VERSION = 2;
/** Bump when any check, weight, band or cap changes, so stored results stay traceable. */
export const RULES_VERSION = "2026.12.5";

const ORDER: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3, not_measured: 4, pass: 5 };

function googleSummary(psi: PsiResult | undefined): GoogleSummary | null {
  if (!psi) return null;
  const m = psi.metrics;
  const secs = (ms?: number) => (ms === undefined ? null : Math.round(ms / 100) / 10);
  return {
    scores: {
      speed: psi.scores.performance,
      everyone_can_use_it: psi.scores.accessibility,
      safe_and_well_built: psi.scores.bestPractices,
      found_on_google: psi.scores.seo,
    },
    timings: {
      first_thing_appears_s: secs(m.fcpMs),
      main_content_appears_s: secs(m.lcpMs),
      page_jumps_score: m.cls ?? null,
      frozen_while_loading_ms: m.tbtMs ?? null,
      fully_shown_s: secs(m.siMs),
    },
    real_visitors: psi.field,
  };
}

export function gradeSite(site: SiteData): Report {
  const checks = new Checks().run(site);

  // Points per area = area max x weighted average of MEASURED checks.
  const areas: Record<string, AreaScore> = {};
  for (const [key, meta] of Object.entries(AREAS)) {
    const mine = checks.filter((c) => c.area === key && c.score !== null);
    const w = mine.reduce((a, c) => a + c.weight, 0);
    const earned = w > 0 ? mine.reduce((a, c) => a + c.weight * (c.score as number), 0) / w : null;
    areas[key] = {
      label: meta.label,
      question: meta.question,
      max: meta.points,
      points: earned === null ? null : Math.round(meta.points * earned),
      percent: earned === null ? null : Math.round(earned * 100),
    };
  }

  // Areas we could not measure at all count as zero: strict, and the report
  // explains why (for example, the site could not be opened).
  const points = Object.values(areas).reduce((a, x) => a + (x.points ?? 0), 0);
  const measured = Object.values(areas).map((a) => a.percent).filter((p): p is number => p !== null);
  const counts = { critical: 0, high: 0, medium: 0, low: 0, pass: 0, not_measured: 0 };
  for (const c of checks) counts[c.severity]++;

  const hacked = checks.some((c) => c.id === "trust.clean" && c.score === 0);
  const googleMeasured = typeof site.pagespeed?.mobile?.scores.performance === "number";
  const raw = fromPoints(points);
  const capped = applyCaps(raw, {
    reachable: site.reachable,
    https: site.https,
    flaggedHacked: hacked,
    criticalCount: counts.critical,
    highCount: counts.high,
    mediumCount: counts.medium,
    googleMeasured,
    lowestAreaPercent: measured.length ? Math.min(...measured) : 0,
  });

  // Most damaging first: severity, then points lost.
  const lost = (c: Check) => c.weight * (1 - (c.score ?? 1));
  const sorted = [...checks].sort((a, b) => ORDER[a.severity] - ORDER[b.severity] || lost(b) - lost(a));

  return {
    version: REPORT_VERSION,
    rules_version: RULES_VERSION,
    url: site.url,
    scanned_at: new Date().toISOString(),
    reachable: site.reachable,
    points,
    max_points: MAX_POINTS,
    raw_grade: raw,
    grade: capped.grade,
    grade_meaning: MEANING[capped.grade],
    caps: capped.caps,
    flagged_hacked: hacked,
    areas,
    counts,
    checks: sorted,
    pages_checked: site.pages.map((p) => ({ url: p.url, status: p.status, load_ms: p.loadMs })),
    // Google's numbers, or our own Lighthouse's when Google's test did not answer ("source" says which).
    google: {
      measured: googleMeasured,
      source: site.pagespeed?.mobile ? "google" : site.lighthouse?.result ? "lighthouse_on_our_server" : null,
      mobile: googleSummary(site.pagespeed?.mobile ?? site.lighthouse?.result ?? undefined),
      desktop: googleSummary(site.pagespeed?.desktop ?? site.lighthouse?.desktop ?? undefined),
      error: site.pagespeed?.error ?? null,
    },
    // Provenance of the real-browser test (internal; the presenter does not pass it on).
    browser_test: site.browser
      ? { ran: !site.browser.error, engine: site.browser.engine, pages: site.browser.pages.length, blocked: site.browser.blocked.length, error: site.browser.error }
      : { ran: false, engine: null, pages: 0, blocked: 0, error: null },
    lighthouse_test: site.lighthouse
      ? { ran: !!site.lighthouse.result, desktop_ran: !!site.lighthouse.desktop, engine: site.lighthouse.engine, error: site.lighthouse.error }
      : { ran: false, engine: null, error: null },
  };
}
