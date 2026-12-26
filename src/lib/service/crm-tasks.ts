/**
 * Step 6 "Create Work" (blueprint 14 §6.6, §13): turn an Analyzer finding into
 * a CRM task. CRM owns the task (status, assignee); the Analyzer keeps only
 * the link (grader_findings.crm_task_id).
 *
 * CRM (Crm-Api app/crm_tasks.py) creates tasks for a signed-in person, not a
 * service: POST {CRM_URL}/v1/crm/organisations/{core_organisation_uuid}/tasks
 * with that person's Core session (Authorization: Bearer). CRM checks with
 * Core that they belong to the organisation and may create tasks
 * (organisation.update), and applies its own approval policy.
 *
 * Automatic tasks (DECISION-008 §2.19: "Fix now" problems on websites AWEN
 * publishes) have no signed-in person, so they send the Analyzer's own Core
 * service key in X-Service-Principal-Key instead. CRM does not accept that on
 * this route yet (its service_auth.py exists but no route uses it), so the
 * automatic path stays off (CRM_AUTO_TASKS=false) until CRM adds it.
 *
 * Used by: api/portal-api.ts (POST /orgs/{org}/sites/{id}/findings/{check}/crm-task),
 *          service/auto-check.ts (automatic tasks).
 */
import type { Finding, Site } from "../db/schema";

export type CrmResult =
  | { ok: true; taskId: string }
  | { ok: false; status: 401 | 403 | 404 | 422 | 502; message: string; release: boolean };

const PRIORITY: Record<string, "low" | "normal" | "high" | "urgent"> = { critical: "urgent", high: "high", medium: "normal", low: "low" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class CrmTaskClient {
  constructor(
    private readonly crmUrl: string,
    private readonly send: typeof fetch = fetch,
  ) {}

  get enabled(): boolean {
    return !!this.crmUrl;
  }

  /** `who`: the signed-in person's Core session, or the Analyzer's service key for automatic tasks. */
  async create(org: string, who: { session: string } | { serviceKey: string }, finding: Finding, site: Site): Promise<CrmResult> {
    const body = {
      title: `Website: ${finding.label}`.slice(0, 200),
      description: [
        `The Analyzer found this on ${site.url}.`,
        `Area: ${finding.area}. Severity: ${finding.severity}. First seen ${finding.firstSeenAt.toISOString().slice(0, 10)}, seen in ${finding.timesSeen} check(s).`,
        "Open the Analyzer report for the pages affected and the steps to fix it. The finding closes itself once a new check confirms the fix.",
        `Reference: analyzer finding ${finding.id} (${finding.checkId}).`,
      ].join("\n"),
      priority: PRIORITY[finding.severity] ?? "normal",
      source_type: "analyzer_finding",
    };
    const auth: Record<string, string> = "session" in who ? { Authorization: `Bearer ${who.session}` } : { "X-Service-Principal-Key": who.serviceKey };
    let res: Response;
    try {
      res = await this.send(`${this.crmUrl.replace(/\/+$/, "")}/v1/crm/organisations/${org}/tasks`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      // Unknown outcome: CRM may or may not have made it. Keep the claim so a quick retry
      // cannot make a second task; it can be retried once the claim goes stale.
      return { ok: false, status: 502, message: "We could not reach the task list. Please try again in a few minutes.", release: false };
    }
    if (res.status === 201 || res.status === 200) {
      const id = ((await res.json().catch(() => null)) as { id?: unknown } | null)?.id;
      if (typeof id === "string" && UUID.test(id)) return { ok: true, taskId: id };
      return { ok: false, status: 502, message: "The task list answered in a way we did not understand.", release: false };
    }
    const detail = String(((await res.json().catch(() => null)) as { detail?: unknown } | null)?.detail ?? "");
    if (res.status === 401) return { ok: false, status: 401, message: "Your sign-in has ended. Please sign in again.", release: true };
    if (res.status === 403)
      return { ok: false, status: 403, message: /requires approval/i.test(detail) ? "Adding tasks needs approval in your organisation first." : "You do not have permission to add tasks for this organisation.", release: true };
    if (res.status === 404) return { ok: false, status: 404, message: "Your organisation is not set up in the task list (CRM) yet.", release: true };
    if (res.status === 422) return { ok: false, status: 422, message: "The task list did not accept this task.", release: true };
    return { ok: false, status: 502, message: "The task list is not available right now. Please try again in a few minutes.", release: res.status < 500 };
  }
}
