/**
 * What happens after an automatic check of a website AWEN published
 * (DECISION-008 §2.16–2.19): the report goes to the client's Client Portal and
 * to HiveNest's staff CRM.
 *
 *   1. Client Portal: POST {CLIENT_PORTAL_WEBHOOK_URL}, Authorization: Bearer {ANALYZER_PORTAL_TOKEN}
 *        { event: "analyzer.report_ready", event_id: "analyzer-report-<scan id>", org,
 *          site_id, site_url, scan_id, trigger, checked_at, grade, grade_meaning, points,
 *          max_points, problem_counts, top_problems: [{label, hint, priority}], sent_at }
 *      The portal also shows the report on its own (widget and Website health
 *      page read it from the API); this notice lets it tell the client at once.
 *      Only the free-plan view is sent (labels and hints), never page-by-page faults.
 *   2. Staff CRM: each open "Fix now" (critical) problem becomes a CRM task, made
 *      with the Analyzer's Core service key. Off until CRM accepts service keys
 *      on its task route (CRM_AUTO_TASKS=true); see crm-tasks.ts.
 *
 * Only for checks triggered by a publish (auto_first, auto_publish) that
 * finished with a report (done, partial), and only for Core organisations.
 *
 * Safe to run twice (the worker may retry a job): the portal notice carries a
 * fixed event_id per check, so the portal drops repeats; a finding that already
 * has a CRM task, or is being added, is skipped (claimCrmTask).
 *
 * Called by: src/worker.ts after each check; wired in server/services.ts.
 * Security: destinations and keys are fixed configuration, never from a request;
 * keys are never logged; TLS verified (default fetch).
 */
import type { Report } from "../grader/types";
import type { CrmTaskClient } from "./crm-tasks";
import type { GraderStore, Scan, Site } from "./store";

export const AUTO_TRIGGERS = ["auto_first", "auto_publish"];
/** A claim older than this (a run that died half way) may be taken over; same as the API. */
const CRM_CLAIM_STALE_MS = 10 * 60_000;
const CORE_ORG = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRIORITY_WORDS: Record<string, string> = { critical: "Fix now", high: "Important", medium: "Should fix", low: "Nice to fix" };

export interface AutoCheckDeps {
  store: GraderStore;
  portal: { url: string; token: string };
  /** Present only when automatic CRM tasks are switched on (CRM_AUTO_TASKS=true and a service key). */
  crm: { client: CrmTaskClient; serviceKey: string } | null;
  send?: typeof fetch;
}

export interface AutoCheckResult {
  portal: "sent" | "failed" | "skipped";
  crmTasks: number;
}

export class AutoCheckFollowUp {
  constructor(private readonly d: AutoCheckDeps) {}

  async handle(scan: Scan | null): Promise<AutoCheckResult> {
    const out: AutoCheckResult = { portal: "skipped", crmTasks: 0 };
    if (!scan || !AUTO_TRIGGERS.includes(scan.trigger) || !["done", "partial"].includes(scan.status) || !scan.report) return out;
    const account = await this.d.store.accountById(scan.accountId);
    if (!account || !account.externalRef.startsWith("org:")) return out;
    const org = account.externalRef.slice(4);
    const site = await this.d.store.siteById(scan.siteId);
    if (!site) return out;

    out.portal = await this.notifyPortal(org, site, scan);
    if (this.d.crm && CORE_ORG.test(org)) out.crmTasks = await this.crmTasks(account.id, org, site);
    return out;
  }

  private async notifyPortal(org: string, site: Site, scan: Scan): Promise<AutoCheckResult["portal"]> {
    const { url, token } = this.d.portal;
    if (!url || !token) return "skipped";
    const r = scan.report as Report;
    const problems = (r.checks ?? []).filter((c) => c.severity in PRIORITY_WORDS);
    const body = {
      event: "analyzer.report_ready",
      event_id: `analyzer-report-${scan.id}`,
      org,
      site_id: site.id,
      site_url: site.url,
      scan_id: scan.id,
      trigger: scan.trigger,
      checked_at: r.scanned_at ?? scan.finishedAt?.toISOString() ?? null,
      grade: r.grade,
      grade_meaning: r.grade_meaning,
      points: r.points,
      max_points: r.max_points,
      problem_counts: { fix_now: r.counts?.critical ?? 0, important: r.counts?.high ?? 0, should_fix: r.counts?.medium ?? 0, nice_to_fix: r.counts?.low ?? 0 },
      // Free-plan view only: what and why, not the exact pages.
      top_problems: problems.slice(0, 3).map((c) => ({ label: c.label, hint: c.hint, priority: PRIORITY_WORDS[c.severity] })),
      sent_at: new Date().toISOString(),
    };
    try {
      const res = await (this.d.send ?? fetch)(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) return "sent";
      console.warn("[auto-check] portal report notice failed", { scan_id: scan.id, http: res.status });
    } catch {
      console.warn("[auto-check] portal report notice failed", { scan_id: scan.id, http: null });
    }
    // The report is still in the portal (it reads the API); only the "ready" notice was missed.
    return "failed";
  }

  /** One CRM task per open "Fix now" problem without one. Returns how many were made. */
  private async crmTasks(accountId: number, org: string, site: Site): Promise<number> {
    const { client, serviceKey } = this.d.crm!;
    let made = 0;
    const open = await this.d.store.forAccount(accountId, (s) => s.findingsForSite(site.id));
    for (const f of open) {
      if (f.status === "resolved" || f.severity !== "critical" || f.crmTaskId) continue;
      const claimed = await this.d.store.forAccount(accountId, (s) => s.claimCrmTask(f.id, new Date(Date.now() - CRM_CLAIM_STALE_MS)));
      if (!claimed) continue;
      const r = await client.create(org, { serviceKey }, f, site);
      await this.d.store.forAccount(accountId, async (s) => {
        if (!r.ok) {
          if (r.release) await s.linkCrmTask(f.id, null);
          console.warn("[auto-check] CRM task not made", { finding: f.id, http: r.status });
          return;
        }
        await s.linkCrmTask(f.id, r.taskId);
        await s.audit({ accountId, actor: "service:analyzer", action: "finding.crm_task", target: `finding:${f.id}`, after: { crm_task_id: r.taskId, automatic: true } });
        made++;
      });
    }
    return made;
  }
}
