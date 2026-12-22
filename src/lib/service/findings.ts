/**
 * Findings history (blueprint 14 §6.8–6.10, §9): after each finished scan,
 * every failed check becomes (or updates) a finding for that site, and
 * findings that a later scan shows as fixed are resolved.
 *
 *   failed check, no finding yet      -> open      (event "opened")
 *   failed check, finding resolved    -> reopened  (event "reopened")
 *   failed check, severity changed    -> unchanged status (event "worse"/"better")
 *   check passed, finding unresolved  -> resolved  (event "resolved"), only when
 *     - the check was actually measured and passed (not "not measured"), and
 *     - this scan checked at least as many pages as the one that last saw the
 *       problem (a 5-page free scan cannot clear a fault found on page 12).
 *   anything else (site unreachable, check not measured, rule removed) -> unchanged:
 *     an inconclusive result is never treated as a fix.
 *
 * Idempotent: a scan older than (or equal to) the last scan applied to a
 * finding is skipped, so retries and out-of-order workers change nothing.
 * The scan reports themselves are never rewritten.
 *
 * Called by: scan-service.ts (run, inside the scan's account transaction).
 */
import type { Check, Problem } from "../grader/check";
import type { Report } from "../grader/types";
import type { Finding, GraderStore, Scan } from "./store";

const PROBLEMS: Problem[] = ["critical", "high", "medium", "low"];
const rank = (s: string) => PROBLEMS.indexOf(s as Problem);

export interface FindingChanges {
  opened: number;
  reopened: number;
  resolved: number;
  changed: number;
}

export class FindingsService {
  constructor(private readonly store: GraderStore) {}

  async record(scan: Scan, report: Report, now = new Date()): Promise<FindingChanges> {
    const out: FindingChanges = { opened: 0, reopened: 0, resolved: 0, changed: 0 };
    if (!report.reachable) return out;

    const scope = Math.max(1, report.pages_checked.length);
    const existing = new Map<string, Finding>((await this.store.findingsForSite(scan.siteId)).map((f) => [f.checkId, f]));
    const event = (f: Finding, kind: string, severity: string) =>
      this.store.addFindingEvent({ findingId: f.id, accountId: f.accountId, scanId: scan.id, kind, severity, rulesVersion: report.rules_version });

    for (const c of report.checks) {
      const f = existing.get(c.id);
      if (f && scan.id <= Math.max(f.lastSeenScanId, f.resolvedScanId ?? 0)) continue;
      if (isProblem(c)) {
        if (!f) {
          const nf = await this.store.insertFinding({
            accountId: scan.accountId, siteId: scan.siteId, checkId: c.id.slice(0, 64), area: c.area.slice(0, 32), label: c.label.slice(0, 191),
            severity: c.severity, firstScanId: scan.id, lastSeenScanId: scan.id, rulesVersion: report.rules_version, scopePages: scope,
            firstSeenAt: now, lastSeenAt: now,
          });
          await event(nf, "opened", c.severity);
          out.opened++;
          continue;
        }
        const back = f.status === "resolved";
        await this.store.updateFinding(f.id, {
          status: back ? "reopened" : f.status, severity: c.severity, area: c.area.slice(0, 32), label: c.label.slice(0, 191),
          lastSeenScanId: scan.id, rulesVersion: report.rules_version, scopePages: scope, timesSeen: f.timesSeen + 1, lastSeenAt: now,
          ...(back ? { resolvedScanId: null, resolvedAt: null, timesReopened: f.timesReopened + 1 } : {}),
        });
        if (back) {
          await event(f, "reopened", c.severity);
          out.reopened++;
        } else if (c.severity !== f.severity) {
          await event(f, rank(c.severity) < rank(f.severity) ? "worse" : "better", c.severity);
          out.changed++;
        }
      } else if (c.severity === "pass" && f && f.status !== "resolved" && scope >= f.scopePages) {
        await this.store.updateFinding(f.id, { status: "resolved", resolvedScanId: scan.id, resolvedAt: now, rulesVersion: report.rules_version });
        await event(f, "resolved", f.severity);
        out.resolved++;
      }
    }
    return out;
  }
}

function isProblem(c: Check): c is Check & { severity: Problem } {
  return PROBLEMS.includes(c.severity as Problem);
}
