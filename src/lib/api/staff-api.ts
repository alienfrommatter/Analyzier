/**
 * Staff API: HiveNest staff see findings across every client website
 * (blueprint 14 §16 "Analyzer dashboard", served by analyzer-dashboard and
 * later Staff CRM). Read-only; Analyzer stays the owner of the records.
 *
 *   GET /staff/findings        list with filters, totals and filter options
 *   GET /staff/findings/{id}   one finding: where, history, latest evidence
 *
 * Security: a Core service token from an allowed staff service with scope
 * analyzer:read:findings. Tokens bound to one organisation are refused,
 * because this view spans all accounts (it reads with system scope).
 * Viewing a finding's evidence is written to the audit log. Inputs pass zod.
 */
import { z } from "zod";
import type { CallerVerifier } from "../auth/callers";
import { AuthError, type ServiceCaller } from "../auth/service-token";
import { AREAS } from "../grader/checks";
import type { Report } from "../grader/types";
import type { FindingRow, GraderStore } from "../service/store";
import type { ApiResponse } from "./portal-api";

const SCOPE = "analyzer:read:findings";
/** Staff-facing services allowed to call this API. */
export const STAFF_CALLERS = ["staff-crm", "analyzer-dashboard"];

const STATUS = ["open", "reopened", "resolved", "unresolved"] as const;
const SEVERITY = ["critical", "high", "medium", "low"] as const;
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const ListQuery = z.object({
  status: z.enum(STATUS).optional(),
  severity: z.enum(SEVERITY).optional(),
  area: z.string().regex(/^[a-z_]{1,32}$/).optional(),
  search: z.string().trim().max(100).optional(),
  site: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  date_from: day.optional(),
  date_to: day.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});

export const STATUS_WORDS: Record<string, string> = { open: "Open", reopened: "Came back", resolved: "Fixed" };

export interface StaffApiDeps {
  tokens: CallerVerifier;
  /** System-scope store (all accounts). */
  store: GraderStore;
}

const err = (status: number, error: string, message: string): ApiResponse => ({ status, body: { error, message } });

export class StaffApi {
  constructor(private readonly d: StaffApiDeps) {}

  /** `path` is the part after /api/v1, starting with "staff". */
  async handle(method: string, path: string, authorization: string | null, query: URLSearchParams): Promise<ApiResponse> {
    path = "/" + path.replace(/^\/+|\/+$/g, "");
    const caller = await this.authorize(authorization, path);
    if (!caller) return err(401, "Unauthorized", "A valid HiveNest staff service token is required.");
    if (caller.org !== null) return err(403, "Forbidden", "This token is limited to one organisation.");
    if (method !== "GET") return err(405, "Method not allowed", "This address is read-only.");

    if (path === "/staff/findings") return this.list(query);
    const m = /^\/staff\/findings\/(\d{1,15})$/.exec(path);
    if (m) return this.detail(caller, Number(m[1]));
    return err(404, "Not found", "There is nothing at this address.");
  }

  private async authorize(header: string | null, path: string): Promise<ServiceCaller | null> {
    try {
      const c = await this.d.tokens.verify(header);
      if (!STAFF_CALLERS.includes(c.service)) throw new AuthError(`service ${c.service} not allowed`);
      if (!c.scopes.includes(SCOPE)) throw new AuthError(`missing scope ${SCOPE}`);
      return c;
    } catch (e) {
      if (!(e instanceof AuthError)) throw e;
      console.warn("[staff-api] auth failed", { path, reason: e.message });
      return null;
    }
  }

  private async list(query: URLSearchParams): Promise<ApiResponse> {
    const raw = Object.fromEntries([...query.entries()].filter(([, v]) => v !== ""));
    const p = ListQuery.safeParse(raw);
    if (!p.success) return err(422, "Invalid request", "One of the filters is not valid.");
    const q = p.data;
    const from = q.date_from ? new Date(`${q.date_from}T00:00:00.000Z`) : undefined;
    const to = q.date_to ? new Date(`${q.date_to}T23:59:59.999Z`) : undefined;
    if ((from && Number.isNaN(from.getTime())) || (to && Number.isNaN(to.getTime()))) return err(422, "Invalid request", "One of the dates is not valid.");

    const { rows, total } = await this.d.store.listFindings({
      status: q.status, severity: q.severity, area: q.area, search: q.search, siteId: q.site, from, to, limit: q.limit, offset: q.offset,
    });
    return {
      status: 200,
      body: {
        findings: rows.map(summary),
        total,
        limit: q.limit,
        offset: q.offset,
        totals: await this.d.store.findingTotals(),
        filter_options: {
          status: { unresolved: "Not fixed yet", ...STATUS_WORDS },
          severity: { critical: "Critical", high: "High", medium: "Medium", low: "Low" },
          area: Object.fromEntries(Object.entries(AREAS).map(([k, a]) => [k, a.label])),
        },
      },
    };
  }

  private async detail(caller: ServiceCaller, id: number): Promise<ApiResponse> {
    const f = await this.d.store.findingById(id);
    if (!f) return err(404, "Not found", "We could not find that finding.");
    const history = await this.d.store.findingEventsFor(id);
    // Evidence: the check as the most relevant scan recorded it (last seen, or the fixing scan).
    const evidenceScanId = f.status === "resolved" && f.resolvedScanId ? f.resolvedScanId : f.lastSeenScanId;
    const scan = await this.d.store.scanById(evidenceScanId);
    const report = (scan?.report ?? null) as Report | null;
    const check = report?.checks.find((c) => c.id === f.checkId) ?? null;
    await this.d.store.audit({ accountId: f.accountId, actor: `service:${caller.service}`, action: "staff.view_finding", target: `finding:${f.id}` });
    return {
      status: 200,
      body: {
        finding: summary(f),
        evidence: check && scan
          ? {
              scan_id: scan.id,
              scanned_at: report?.scanned_at ?? null,
              rules_version: scan.rulesVersion,
              severity: check.severity,
              hint: check.hint,
              detail: check.detail,
              fix: check.fix,
              pages: check.pages,
            }
          : null,
        history: history.map((e) => ({ kind: e.kind, severity: e.severity, scan_id: e.scanId, rules_version: e.rulesVersion, at: e.createdAt.toISOString() })),
      },
    };
  }
}

function summary(f: FindingRow) {
  return {
    id: f.id,
    check_id: f.checkId,
    label: f.label,
    area: f.area,
    area_label: AREAS[f.area]?.label ?? f.area,
    severity: f.severity,
    status: f.status,
    status_label: STATUS_WORDS[f.status] ?? f.status,
    site: { id: f.siteId, host: f.host, url: f.siteUrl },
    account: { id: f.accountId, ref: f.accountRef, name: f.accountName },
    first_scan_id: f.firstScanId,
    last_seen_scan_id: f.lastSeenScanId,
    resolved_scan_id: f.resolvedScanId,
    rules_version: f.rulesVersion,
    times_seen: f.timesSeen,
    times_reopened: f.timesReopened,
    first_seen_at: f.firstSeenAt.toISOString(),
    last_seen_at: f.lastSeenAt.toISOString(),
    resolved_at: f.resolvedAt?.toISOString() ?? null,
  };
}
