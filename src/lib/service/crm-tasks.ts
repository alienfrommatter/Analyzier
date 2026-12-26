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
 * publishes) have no signed-in person. They use CRM's Analyzer intake route
 * instead (Crm-Api app/crm_inbound_api.py, and the same route in its
 * TypeScript rebuild): POST {CRM_URL}/v1/crm/api/tasks/from-finding with the
 * Analyzer's own Core service key (X-Service-Principal-Key, scope
 * crm.task.from_finding) and X-Organisation-ID = the client's Core
 * organisation UUID. CRM wants a UUID for the finding; ours are numbers, so
 * findingUuid() derives a fixed one (UUID v5), and CRM's rebuild uses it to
 * refuse a second task for the same finding.
 *
 * Used by: api/portal-api.ts (POST /orgs/{org}/sites/{id}/findings/{check}/crm-task),
 *          service/auto-check.ts (automatic tasks).
 */
import { createHash } from "node:crypto";
import type { Finding, Site } from "../db/schema";

export type CrmResult =
  | { ok: true; taskId: string }
  | { ok: false; status: 401 | 403 | 404 | 422 | 502; message: string; release: boolean };

const PRIORITY: Record<string, "low" | "normal" | "high" | "urgent"> = { critical: "urgent", high: "high", medium: "normal", low: "low" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Fixed namespace for Analyzer finding ids (random, chosen once; never change it). */
const FINDING_NAMESPACE = "6f1c2b7e-9d4a-4c55-8e2f-3a9b0d17c4e8";

/** The finding's id as a UUID (RFC 4122 version 5): the same finding always gives the same UUID. */
export function findingUuid(findingId: number): string {
  const ns = Buffer.from(FINDING_NAMESPACE.replace(/-/g, ""), "hex");
  const h = createHash("sha1").update(ns).update(`analyzer-finding:${findingId}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50; // version 5
  h[8] = (h[8] & 0x3f) | 0x80; // RFC 4122 variant
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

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
    const title = `Website: ${finding.label}`.slice(0, 200);
    const description = [
        `The Analyzer found this on ${site.url}.`,
        `Area: ${finding.area}. Severity: ${finding.severity}. First seen ${finding.firstSeenAt.toISOString().slice(0, 10)}, seen in ${finding.timesSeen} check(s).`,
        "Open the Analyzer report for the pages affected and the steps to fix it. The finding closes itself once a new check confirms the fix.",
        `Reference: analyzer finding ${finding.id} (${finding.checkId}).`,
      ].join("\n").slice(0, 5000);
    const priority = PRIORITY[finding.severity] ?? "normal";
    const base = this.crmUrl.replace(/\/+$/, "");
    // A person: CRM's task route, as that person. The Analyzer itself: CRM's Analyzer intake route.
    const [url, headers, body] =
      "session" in who
        ? [`${base}/v1/crm/organisations/${org}/tasks`, { Authorization: `Bearer ${who.session}` }, { title, description, priority, source_type: "analyzer_finding" }]
        : [
            `${base}/v1/crm/api/tasks/from-finding`,
            { "X-Service-Principal-Key": who.serviceKey, "X-Organisation-ID": org },
            {
              analyzer_finding_id: findingUuid(finding.id),
              analyzer_finding_type: finding.checkId.slice(0, 100),
              severity: finding.severity.slice(0, 20),
              title,
              description,
              priority,
            },
          ];
    let res: Response;
    try {
      res = await this.send(url, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      // Unknown outcome: CRM may or may not have made it. Keep the claim so a quick retry
      // cannot make a second task; it can be retried once the claim goes stale.
      return { ok: false, status: 502, message: "We could not reach the task list. Please try again in a few minutes.", release: false };
    }
    if (res.status === 201 || res.status === 200) {
      // The task route answers the task itself; the intake route answers {task: {...}, analyzer_finding_id}.
      const r = (await res.json().catch(() => null)) as { id?: unknown; task?: { id?: unknown } } | null;
      const id = "session" in who ? r?.id : r?.task?.id;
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
