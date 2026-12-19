/**
 * One graded check (e.g. "Every page has a title").
 *
 * Plain words for clients live in `hint` (free plan). The exact fault and
 * fix live in `detail`, `fix` and `pages` (paid plan only: the presenter
 * removes them for free accounts on the server).
 *
 * Severity comes from the score, so every check is strict the same way:
 *   score >= 0.999 -> pass
 *   score >= 0.5   -> one level milder than the check's worst severity
 *   score <  0.5   -> the check's worst severity
 *   score null     -> not measured (no points either way, shown as such)
 */

export type Problem = "critical" | "high" | "medium" | "low";
export type Severity = Problem | "pass" | "not_measured";

export interface PageNote {
  url: string;
  note: string;
}

export interface Check {
  id: string;
  area: string;
  label: string;
  weight: number;
  score: number | null;
  severity: Severity;
  hint: string;
  detail: string;
  fix: string;
  pages: PageNote[];
}

const LEVELS: Problem[] = ["critical", "high", "medium", "low"];

export function makeCheck(
  id: string,
  area: string,
  label: string,
  weight: number,
  score: number | null,
  worst: Problem,
  hint: string,
  detail = "",
  fix = "",
  pages: PageNote[] = [],
): Check {
  let s: number | null = score;
  let severity: Severity;
  if (s === null || Number.isNaN(s)) {
    s = null;
    severity = "not_measured";
  } else {
    s = Math.max(0, Math.min(1, s));
    if (s >= 0.999) severity = "pass";
    else if (s >= 0.5) severity = LEVELS[Math.min(LEVELS.length - 1, LEVELS.indexOf(worst) + 1)];
    else severity = worst;
  }
  return { id, area, label, weight, score: s, severity, hint, detail, fix, pages: pages.slice(0, 50) };
}
