/**
 * Turns a stored report into what a client sees, in plain words.
 *   free  grade, areas, Google numbers and a hint for each problem; the
 *         exact faults, pages and fixes are REMOVED here, on the server.
 *   paid  adds what is wrong, how to fix it, the pages, and a by-page view.
 * Also builds the client-portal widget and the Website Watch summary.
 *
 * Called by: api/portal-api.ts, api/standalone.ts.
 */
import type { Problem } from "../grader/check";
import { AREAS } from "../grader/checks";
import { BANDS, MAX_POINTS } from "../grader/grade";
import type { Report } from "../grader/types";
import type { Allowance, Plan } from "./plans";
import type { Scan, Watch } from "./store";

export const SEVERITY_WORDS: Record<Problem, string> = {
  critical: "Fix now",
  high: "Important",
  medium: "Should fix",
  low: "Nice to fix",
};

export const UPGRADE_MESSAGE = "Upgrade to see exactly what is wrong on each page and the steps to fix it, with unlimited scans.";

const isProblem = (s: string): s is Problem => s in SEVERITY_WORDS;

export function areaStatus(pct: number | null): string {
  if (pct === null) return "Not checked";
  if (pct >= 95) return "Excellent";
  if (pct >= 85) return "Good";
  if (pct >= 70) return "Needs work";
  if (pct >= 50) return "Poor";
  return "Failing";
}

export function present(report: Report, plan: Plan, extra: Record<string, unknown> = {}) {
  const paid = plan === "paid";
  const areaLabel = (a: string) => AREAS[a]?.label ?? a;
  const problems: Record<string, unknown>[] = [];
  const passed: { area: string; label: string }[] = [];
  const lockedPages = new Set<string>();

  for (const c of report.checks ?? []) {
    if (c.severity === "pass") {
      passed.push({ area: areaLabel(c.area), label: c.label });
      continue;
    }
    if (!isProblem(c.severity)) continue;
    const item: Record<string, unknown> = {
      id: c.id, area: areaLabel(c.area), label: c.label,
      priority: SEVERITY_WORDS[c.severity], severity: c.severity, hint: c.hint,
    };
    if (paid) {
      item.what_is_wrong = c.detail;
      item.how_to_fix = c.fix;
      item.pages = c.pages;
    } else {
      c.pages.forEach((p) => lockedPages.add(p.url));
    }
    problems.push(item);
  }

  const out: Record<string, unknown> = {
    url: report.url ?? "",
    checked_at: report.scanned_at ?? null,
    plan: paid ? "paid" : "free",
    grade: report.grade ?? "F",
    grade_meaning: report.grade_meaning ?? "",
    points: report.points ?? 0,
    max_points: report.max_points ?? MAX_POINTS,
    grade_scale: BANDS.map(([grade, from]) => ({ grade, from_points: from })),
    why_not_higher: (report.caps ?? []).map((c) => c.reason),
    website_could_be_opened: Boolean(report.reachable),
    warning_hacked: Boolean(report.flagged_hacked),
    // Fixed order: jsonb in PostgreSQL does not keep key order.
    areas: Object.fromEntries(
      Object.keys(AREAS)
        .filter((k) => report.areas?.[k])
        .map((k) => [k, { ...report.areas[k], status: areaStatus(report.areas[k].percent) }]),
    ),
    problem_counts: {
      fix_now: report.counts?.critical ?? 0,
      important: report.counts?.high ?? 0,
      should_fix: report.counts?.medium ?? 0,
      nice_to_fix: report.counts?.low ?? 0,
      passed: report.counts?.pass ?? 0,
    },
    problems,
    passed,
    google: report.google ?? { measured: false },
    pages_checked: (report.pages_checked ?? []).length,
    // Which rules graded this report and what measured it (blueprint 14 §9 and §12; RESULT_CONTRACT.md).
    // Reports stored before rules 2026.12.2 may lack the test fields: those read as not run.
    provenance: {
      report_version: report.version ?? 1,
      rules_version: report.rules_version ?? null,
      measured_by: {
        google: Boolean(report.google?.measured),
        lighthouse_on_our_server: Boolean(report.lighthouse_test?.ran),
        real_browser: Boolean(report.browser_test?.ran),
      },
    },
  };
  if (report.error) out.error = report.error;

  if (paid) {
    out.by_page = byPage(report);
  } else {
    out.locked = { exact_faults_hidden: problems.length, pages_with_problems: lockedPages.size, message: UPGRADE_MESSAGE };
  }
  return { ...out, ...extra };
}

/** Small summary for the client-portal dashboard widget. */
export function widget(latest: Scan | null, activated: boolean, allowance: Allowance, watch: Watch | null, checking = false) {
  if (!activated) {
    return {
      state: "not_activated",
      headline: "Get a report on your current website standing",
      body: "See how your website scores on speed, Google, AI search, design, ease of use and safety, graded from F to SSS.",
      button: "Get my report",
    };
  }
  const r = latest?.report as Report | null | undefined;
  if (!latest || !r) {
    // "checking" keeps state no_report, so portal pages that only know the three states still show it.
    if (checking) return { state: "no_report", checking: true, headline: "Your website is being checked", body: "Your report will be ready in about a minute. Refresh this page to see it.", button: "See progress", allowance };
    return { state: "no_report", checking: false, headline: "Your website has not been checked yet", body: "Run your first check to see your grade.", button: "Check my website", allowance };
  }
  const first = (r.checks ?? []).find((c) => isProblem(c.severity));
  return {
    state: "ready",
    /** A newer check is running (for example after a new publish); this grade is from the last one. */
    checking,
    grade: r.grade,
    grade_meaning: r.grade_meaning,
    points: r.points,
    max_points: r.max_points,
    checked_at: latest.createdAt.toISOString(),
    fix_now: r.counts?.critical ?? 0,
    important: r.counts?.high ?? 0,
    top_problem: first ? { label: first.label, hint: first.hint, priority: SEVERITY_WORDS[first.severity as Problem] } : null,
    watch: watchSummary(watch),
    allowance,
    button: "See full report",
  };
}

/** Website Watch status in plain words; recommends it when off (never switched on for them). */
export function watchSummary(watch: Watch | null) {
  if (!watch || !watch.enabled) {
    return {
      on: false,
      recommended: true,
      message:
        "We recommend turning on Website Watch. We will check your site regularly and tell you straight away if it goes down, slows down, or changes unexpectedly (for example if it is hacked).",
    };
  }
  const message =
    watch.lastStatus === "ok" ? "All good at the last check." : watch.lastStatus === "problem" ? "We found a problem at the last check." : "Waiting for the first check.";
  return { on: true, recommended: false, frequency: watch.frequency, last_checked: watch.lastRunAt?.toISOString() ?? null, message };
}

/** Paid problems grouped by page; site-wide issues go under "Whole website". */
function byPage(report: Report) {
  const home = (report.url ?? "").replace(/\/+$/, "");
  const groups = new Map<string, Record<string, unknown>[]>();
  const add = (k: string, v: Record<string, unknown>) => groups.set(k, [...(groups.get(k) ?? []), v]);
  for (const c of report.checks ?? []) {
    if (!isProblem(c.severity)) continue;
    const entry = { label: c.label, priority: SEVERITY_WORDS[c.severity], how_to_fix: c.fix };
    if (!c.pages.length) {
      add("Whole website", { ...entry, what_is_wrong: c.detail });
      continue;
    }
    for (const p of c.pages) add(p.url.replace(/\/+$/, "") === home ? "Home page" : p.url, { ...entry, what_is_wrong: p.note });
  }
  const order = (k: string) => (k === "Home page" ? 0 : k === "Whole website" ? 1 : 2);
  return [...groups.keys()]
    .sort((a, b) => order(a) - order(b) || (a < b ? -1 : a > b ? 1 : 0))
    .map((page) => ({ page, problems: groups.get(page)! }));
}
