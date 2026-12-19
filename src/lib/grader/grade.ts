/**
 * Grades F, E, D, C, B, A, S, SS, SSS on a 1000-point scale, plus "caps".
 *
 * Why caps: points alone let a site average out a serious problem (great
 * design, but no HTTPS). Caps stop that: one serious problem holds the
 * whole grade back. This is deliberately strict so problems do not "fall
 * through the gaps".
 */
import type { GradeLetter } from "./types";

export const MAX_POINTS = 1000;

/** Minimum points for each grade, best first. */
export const BANDS: [GradeLetter, number][] = [
  ["SSS", 970],
  ["SS", 930],
  ["S", 880],
  ["A", 800],
  ["B", 700],
  ["C", 600],
  ["D", 480],
  ["E", 350],
  ["F", 0],
];

export const MEANING: Record<GradeLetter, string> = {
  SSS: "Outstanding. One of the best websites we check.",
  SS: "Excellent. Only tiny things left to polish.",
  S: "Very strong. A few small improvements left.",
  A: "Good, but there is still clear room to grow.",
  B: "Fair. Several things are holding you back.",
  C: "Below standard. Customers are likely being lost.",
  D: "Weak. Important problems need fixing soon.",
  E: "Poor. Many basics are missing or broken.",
  F: "Failing. Your website is hurting your business.",
};

export function fromPoints(points: number): GradeLetter {
  for (const [grade, min] of BANDS) if (points >= min) return grade;
  return "F";
}

/** 0 = F ... 8 = SSS */
export function rank(grade: GradeLetter): number {
  return BANDS.length - 1 - BANDS.findIndex(([g]) => g === grade);
}

export function lower(a: GradeLetter, b: GradeLetter): GradeLetter {
  return rank(a) <= rank(b) ? a : b;
}

export interface CapContext {
  reachable: boolean;
  https: boolean;
  flaggedHacked: boolean;
  criticalCount: number;
  highCount: number;
  mediumCount: number;
  googleMeasured: boolean;
  lowestAreaPercent: number;
}

export function applyCaps(grade: GradeLetter, ctx: CapContext) {
  const rules: { when: boolean; max: GradeLetter; reason: string }[] = [
    { when: !ctx.reachable, max: "F", reason: "We could not open your website." },
    { when: ctx.flaggedHacked, max: "F", reason: "Your website shows signs of being hacked or tampered with." },
    { when: !ctx.https, max: "D", reason: "Your website is not secure (no padlock / HTTPS)." },
    { when: ctx.criticalCount >= 3, max: "D", reason: "There are 3 or more serious problems." },
    { when: ctx.criticalCount >= 1, max: "C", reason: "There is at least one serious problem." },
    { when: ctx.highCount >= 1, max: "A", reason: "Important problems must all be fixed before an S grade." },
    { when: !ctx.googleMeasured, max: "A", reason: "Google's speed test did not run, so we cannot award an S grade." },
    { when: ctx.lowestAreaPercent < 90, max: "S", reason: "Every area must score at least 90% for SS." },
    {
      when: ctx.mediumCount >= 1 || ctx.lowestAreaPercent < 95,
      max: "SS",
      reason: "SSS needs every area at 95% or more and no medium problems.",
    },
  ];
  const caps = rules
    .filter((r) => r.when && rank(r.max) < rank(grade))
    .map((r) => ({ max: r.max, reason: r.reason }));
  let out = grade;
  for (const c of caps) out = lower(out, c.max);
  return { grade: out, caps };
}
