/**
 * Service-to-service API for the client portal, AWEN (R1 client websites)
 * and CLARUS. Same contract as the PHP Analyzer's /api/v2, now served at
 * /api/v1 (Stack Standard) with /api/v2 kept as an alias for the PHP
 * portal drop-ins.
 *
 *   POST /events/site-published          first automatic check (free gift)
 *   GET  /orgs/{org}/widget              dashboard widget
 *   POST /orgs/{org}/activate            client switched the widget on
 *   GET  /orgs/{org}/sites               websites with grade and watch
 *   POST /orgs/{org}/scans               start a check (counts toward the free 10)
 *   GET  /orgs/{org}/scans/{id}          status, and the report when ready
 *   GET  /orgs/{org}/sites/{id}/report   latest report, history, watch
 *   PUT  /orgs/{org}/sites/{id}/watch    Website Watch on/off
 *   GET  /orgs/{org}/sites/{id}/alerts   watch alerts
 *   PUT  /orgs/{org}/plan                portal tells us the org's package
 *   POST /orgs/{org}/sites/{id}/findings/{check}/crm-task
 *                                        add the finding to the CRM task list, as the person
 *                                        signed in to the portal (X-Core-User-Session); org = Core org id
 *
 * Security: every route needs a Core service key (or token) with the right scope;
 * an org-bound token only reaches its own org; every site/scan lookup is
 * scoped to the account (tenant isolation, tested). Inputs pass zod.
 * Auth failures never say why (logged server-side only).
 */
import { z } from "zod";
import type { CallerVerifier } from "../auth/callers";
import { AuthError, type ServiceCaller } from "../auth/service-token";
import type { Finding, Site } from "../db/schema";
import type { CrmTaskClient } from "../service/crm-tasks";
import type { PlanService } from "../service/plans";
import type { GraderStore as Store } from "../service/store";
import { present, watchSummary, widget } from "../service/presenter";
import type { Report } from "../grader/types";
import type { ScanService } from "../service/scan-service";
import type { Account, GraderStore, Scan } from "../service/store";
import type { WatchService } from "../service/watch-service";

const READ = "analyzer:read:report";
const SCAN = "analyzer:write:scan";
const PLAN = "analyzer:write:plan";
/** Services allowed to use this API. AWEN deploys R1 client websites. */
export const CALLERS = ["client-portal", "awen", "clarus"];
const CORE_ORG = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION = /^[A-Za-z0-9._~+/=-]{20,512}$/;
/** A claim older than this (a request that died half way) may be taken over. */
const CRM_CLAIM_STALE_MS = 10 * 60_000;
const ORG = /^[A-Za-z0-9_-]{1,64}$/;

export interface ApiResponse {
  status: number;
  body: unknown;
}

export interface Scoped {
  store: GraderStore;
  plans: PlanService;
  scans: ScanService;
  watch: WatchService;
}

export interface PortalApiDeps {
  tokens: CallerVerifier;
  /** System-scope store: token org checks and finding the account only. */
  store: GraderStore;
  /** Services bound to an account-scoped store (row-level security applies). */
  scoped: (store: Store) => Scoped;
  /** CRM task list (Crm-Api); null = not connected. */
  crm?: CrmTaskClient | null;
  /** How long POST /scans may wait for the result (v2 compatibility). */
  waitForScan?: (scanId: number, ms: number) => Promise<Scan | null>;
}

const SitePublished = z.object({
  org: z.string().regex(ORG),
  url: z.string().trim().min(1).max(2048),
  kind: z.enum(["business", "individual"]).optional(),
  display_name: z.string().max(191).optional(),
  site_ref: z.string().max(191).optional(),
});
const StartScan = z.object({ url: z.string().trim().max(2048).default(""), wait: z.boolean().optional() });
const SetWatch = z.object({ on: z.boolean().default(false), frequency: z.enum(["hourly", "daily", "weekly"]).default("weekly") });
const SetPlan = z.object({
  package: z.string().max(64).nullable().optional(),
  expires_at: z.string().datetime({ offset: true }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}:\d{2})?$/)).nullable().optional(),
});

const err = (status: number, error: string, message: string): ApiResponse => ({ status, body: { error, message } });
const unauthorized = () => err(401, "Unauthorized", "A valid HiveNest service token is required.");
const notFound = (what = "There is nothing at this address.") => err(404, "Not found", what);
const invalid = (message: string) => err(422, "Invalid request", message);

export class PortalApi {
  constructor(private readonly d: PortalApiDeps) {}

  /** `path` is the part after /api/v1 (or /api/v2); `legacy` = called through /api/v2. */
  async handle(method: string, path: string, authorization: string | null, body: unknown, legacy = false, coreSession: string | null = null): Promise<ApiResponse> {
    path = "/" + path.replace(/^\/+|\/+$/g, "");

    if (method === "POST" && path === "/events/site-published") {
      const caller = await this.authorize(authorization, CALLERS, SCAN, path);
      return caller ? this.sitePublished(caller, body) : unauthorized();
    }

    const m = /^\/orgs\/([^/]+)(\/.*)?$/.exec(path);
    if (!m || !ORG.test(m[1])) return notFound();
    const org = m[1];
    const rest = m[2] ?? "";
    const scope = method === "GET" ? READ : rest === "/plan" ? PLAN : SCAN;
    const caller = await this.authorize(authorization, rest === "/plan" ? ["client-portal"] : CALLERS, scope, path);
    if (!caller) return unauthorized();
    if (caller.org !== null && caller.org !== org) return err(403, "Forbidden", "This token is for a different organisation.");

    // Find (or create) the account with system scope, then do everything else
    // inside a transaction that row-level security limits to this account.
    const account = await this.d.store.account(`org:${org}`, { kind: "business", source: caller.service });
    const scoped = (fn: (c: Scoped) => Promise<ApiResponse>) => this.d.store.forAccount(account.id, (store) => fn(this.d.scoped(store)));

    let t: RegExpExecArray | null;
    if (method === "POST" && (t = /^\/sites\/(\d{1,15})\/findings\/([a-z0-9._-]{1,64})\/crm-task$/.exec(rest))) {
      return this.crmTask(account, caller, org, Number(t[1]), t[2], coreSession);
    }

    if (method === "POST" && rest === "/scans") {
      const res = await scoped((c) => this.startScan(c, account, caller, body));
      // v2 callers (PHP portal) expect the finished report in this response; wait OUTSIDE
      // the transaction so the job is queued and the worker's result is visible.
      const wait = (body as { wait?: unknown } | null)?.wait;
      const scanId = (res.body as { scan_id?: number }).scan_id;
      if (res.status === 202 && scanId && (wait === true || (legacy && wait !== false)) && this.d.waitForScan) {
        await this.d.waitForScan(scanId, 120_000);
        return scoped(async (c) => {
          const scan = await c.store.scanForAccount(account.id, scanId);
          return scan ? this.scanBody(c, (await c.store.accountById(account.id))!, scan, scan.siteId, scan.status === "done" || scan.status === "partial" ? 200 : 202) : notFound();
        });
      }
      return res;
    }

    return scoped(async (c) => {
      let s: RegExpExecArray | null;
      if (method === "GET" && rest === "/widget") return { status: 200, body: await this.widget(c, account) };
      if (method === "POST" && rest === "/activate") return this.activate(c, account, caller);
      if (method === "GET" && rest === "/sites") return { status: 200, body: { sites: await this.siteList(c, account), allowance: await c.plans.allowance(account) } };
      if (method === "GET" && (s = /^\/scans\/(\d{1,15})$/.exec(rest))) return this.scanReport(c, account, Number(s[1]));
      if (method === "GET" && (s = /^\/sites\/(\d{1,15})\/report$/.exec(rest))) return this.siteReport(c, account, Number(s[1]));
      if (method === "PUT" && (s = /^\/sites\/(\d{1,15})\/watch$/.exec(rest))) return this.setWatch(c, account, caller, Number(s[1]), body);
      if (method === "GET" && (s = /^\/sites\/(\d{1,15})\/alerts$/.exec(rest))) return this.alerts(c, account, Number(s[1]));
      if (method === "PUT" && rest === "/plan") return this.setPlan(c, account, caller, body);
      return notFound();
    });
  }

  /**
   * Finding -> CRM task (blueprint 14 §6.6). Three steps so a repeat can never
   * make a second task: claim the finding (committed), ask CRM as the person,
   * then link the task (or release the claim when CRM said no).
   */
  private async crmTask(account: Account, caller: ServiceCaller, org: string, siteId: number, checkId: string, session: string | null): Promise<ApiResponse> {
    const crm = this.d.crm;
    if (!crm?.enabled) return err(503, "Not available", "The task list (CRM) is not connected on this server.");
    if (!CORE_ORG.test(org)) return invalid("This organisation is not linked to a Core organisation, so it has no task list.");
    if (!session || !SESSION.test(session)) return err(401, "Unauthorized", "Send the signed-in person's Core session (X-Core-User-Session).");

    const step1 = await this.d.store.forAccount(account.id, async (store): Promise<{ done: ApiResponse } | { site: Site; finding: Finding }> => {
      const site = await store.siteForAccount(account.id, siteId);
      if (!site) return { done: notFound("We could not find that website.")};
      const finding = (await store.findingsForSite(site.id)).find((f) => f.checkId === checkId && f.status !== "resolved");
      if (!finding) return { done: notFound("That problem is not open on this website.")};
      if (finding.crmTaskId) return { done: { status: 200, body: { crm_task_id: finding.crmTaskId, created: false } }};
      if (!(await store.claimCrmTask(finding.id, new Date(Date.now() - CRM_CLAIM_STALE_MS)))) {
        return { done: err(409, "In progress", "This problem is already being added to the task list.")};
      }
      return { site, finding};
    });
    if ("done" in step1) return step1.done;

    const r = await crm.create(org, { session }, step1.finding, step1.site);
    return this.d.store.forAccount(account.id, async (store) => {
      if (!r.ok) {
        if (r.release) await store.linkCrmTask(step1.finding.id, null);
        return err(r.status, r.status === 401 ? "Unauthorized" : "Not added", r.message);
      }
      await store.linkCrmTask(step1.finding.id, r.taskId);
      await store.audit({ accountId: account.id, actor: `service:${caller.service}`, action: "finding.crm_task", target: `finding:${step1.finding.id}`, before: null, after: { crm_task_id: r.taskId } });
      return { status: 201, body: { crm_task_id: r.taskId, created: true } };
    });
  }

  private async authorize(header: string | null, services: string[], scope: string, path: string): Promise<ServiceCaller | null> {
    try {
      const c = await this.d.tokens.verify(header);
      if (!services.includes(c.service)) throw new AuthError(`service ${c.service} not allowed`);
      if (!c.scopes.includes(scope)) throw new AuthError(`missing scope ${scope}`);
      return c;
    } catch (e) {
      if (!(e instanceof AuthError)) throw e; // a database/network fault is a 500, not a 401
      console.warn("[portal-api] auth failed", { path, reason: e.message });
      return null;
    }
  }

  // ------------------------------------------------------------------

  private async sitePublished(caller: ServiceCaller, raw: unknown): Promise<ApiResponse> {
    const p = SitePublished.safeParse(raw);
    if (!p.success) return invalid("Send the organisation id (org) and the website address (url).");
    const b = p.data;
    if (caller.org !== null && caller.org !== b.org) return err(403, "Forbidden", "This token is for a different organisation.");
    let host = "";
    try {
      host = new URL(/^https?:\/\//i.test(b.url) ? b.url : `https://${b.url}`).hostname;
    } catch {
      return invalid("Send the organisation id (org) and the website address (url).");
    }
    const account = await this.d.store.account(`org:${b.org}`, { kind: b.kind ?? "business", source: caller.service, displayName: b.display_name });

    // Every publish is checked (DECISION-008 §2.18): the first one is the free first check,
    // later ones re-check the changed site. Both are free. A check already running for the
    // site is joined, so rapid re-publishing never stacks up checks.
    return this.d.store.forAccount(account.id, async (store) => {
      const c = this.d.scoped(store);
      const known = await c.store.siteByHost(account.id, host);
      const trigger = known && (await c.store.latestScan(known.id)) ? "auto_publish" : "auto_first";
      const r = await c.scans.request(account, b.url, trigger, {
        via: `${caller.service}_site_published`, externalSiteRef: b.site_ref ?? null, requestedBy: `service:${caller.service}`, reuseFinished: false,
      });
      if (!r.ok) return { status: 422, body: { error: r.code, message: r.error } };
      // Show the report straight away (DECISION-008 §2.17): no "Get a report" step for websites HiveNest built.
      const fresh = await c.store.accountById(account.id);
      if (fresh && fresh.widgetActivatedAt === null) {
        await c.store.updateAccount(account.id, { widgetActivatedAt: new Date() });
        await c.store.audit({ accountId: account.id, actor: `service:${caller.service}`, action: "widget.activate", target: `site:${r.site.id}`, after: { reason: "site_published" } });
      }
      if (!r.reused) await c.store.audit({ accountId: account.id, actor: `service:${caller.service}`, action: `scan.${trigger}`, target: `site:${r.site.id}`, after: { scan_id: r.scan.id } });
      return {
        status: 202,
        body: {
          status: r.reused ? "check_in_progress" : "scan_started", scan_id: r.scan.id, site_id: r.site.id,
          message: "We are checking the website. The report appears in the client portal in about a minute.",
        },
      };
    });
  }

  private async widget(c: Scoped, account: Account) {
    const sites = await c.store.sites(account.id);
    const primary = sites[0] ?? null;
    const latest = primary ? await c.store.latestScan(primary.id) : null;
    const newest = primary ? await c.store.newestScan(primary.id) : null;
    const checking = !!newest && (newest.status === "queued" || newest.status === "running");
    const w = widget(latest, account.widgetActivatedAt !== null, await c.plans.allowance(account), primary ? await c.store.watch(primary.id) : null, checking);
    return { ...w, site_id: primary?.id ?? null, site_url: primary?.url ?? null, plan: c.plans.plan(account) };
  }

  private async activate(c: Scoped, account: Account, caller: ServiceCaller): Promise<ApiResponse> {
    if (account.widgetActivatedAt === null) {
      await c.store.updateAccount(account.id, { widgetActivatedAt: new Date() });
      await c.store.audit({ accountId: account.id, actor: `service:${caller.service}`, action: "widget.activate" });
    }
    return { status: 200, body: await this.widget(c, (await c.store.accountById(account.id))!) };
  }

  private async siteList(c: Scoped, account: Account) {
    const out = [];
    for (const s of await c.store.sites(account.id)) {
      const [last] = await c.store.history(s.id, 1);
      out.push({
        id: s.id, url: s.url, grade: last?.grade ?? null, points: last?.points ?? null,
        checked_at: last?.createdAt.toISOString() ?? null, watch: watchSummary(await c.store.watch(s.id)),
      });
    }
    return out;
  }

  private async startScan(c: Scoped, account: Account, caller: ServiceCaller, raw: unknown): Promise<ApiResponse> {
    const p = StartScan.safeParse(raw ?? {});
    if (!p.success) return invalid("Send the website address (url).");
    const r = await c.scans.request(account, p.data.url, "manual", { requestedBy: `service:${caller.service}` });
    if (!r.ok) {
      return { status: r.code === "limit_reached" ? 402 : 422, body: { error: r.code, message: r.error, allowance: await c.plans.allowance(account) } };
    }
    if (!r.reused) await c.store.audit({ accountId: account.id, actor: `service:${caller.service}`, action: "scan.request", target: `site:${r.site.id}`, after: { scan_id: r.scan.id } });

    const scan = r.scan;
    const fresh = (await c.store.accountById(account.id))!;
    return this.scanBody(c, fresh, scan, r.site.id, hasReport(scan) ? 200 : 202);
  }

  private async scanBody(c: Scoped, account: Account, scan: Scan, siteId: number, status = 200): Promise<ApiResponse> {
    const extra = {
      scan_id: scan.id, site_id: siteId, scan_status: scan.status,
      allowance: await c.plans.allowance(account), watch: watchSummary(await c.store.watch(siteId)),
    };
    if (!hasReport(scan)) {
      const finished = !["queued", "running"].includes(scan.status);
      return { status, body: { ...extra, message: finished ? scan.error ?? "The check did not finish." : "We are checking the website. This takes about a minute." } };
    }
    // Shown at the CURRENT plan: upgrading unlocks the detail of past reports.
    return { status, body: present(scan.report as Report, c.plans.plan(account), extra) };
  }

  private async scanReport(c: Scoped, account: Account, scanId: number): Promise<ApiResponse> {
    const scan = await c.store.scanForAccount(account.id, scanId);
    if (!scan) return notFound("We could not find that report.");
    return this.scanBody(c, account, scan, scan.siteId);
  }

  private async siteReport(c: Scoped, account: Account, siteId: number): Promise<ApiResponse> {
    const site = await c.store.siteForAccount(account.id, siteId);
    if (!site) return notFound("We could not find that website.");
    const latest = await c.store.latestScan(siteId);
    const plan = c.plans.plan(account);
    return {
      status: 200,
      body: {
        site: { id: siteId, url: site.url },
        report: latest ? present(latest.report as Report, plan, { scan_id: latest.id, scan_status: latest.status }) : null,
        history: (await c.store.history(siteId, 12)).map((h) => ({ ...h, created_at: h.createdAt.toISOString(), createdAt: undefined })),
        watch: watchSummary(await c.store.watch(siteId)),
        watch_options: c.plans.watchFrequencies(plan),
        allowance: await c.plans.allowance(account),
        // "Add to our task list" (POST .../findings/{check}/crm-task): offered only when CRM is
        // connected; problems already on the list map to their CRM task id.
        crm: {
          enabled: !!this.d.crm?.enabled,
          tasks: Object.fromEntries(
            (await c.store.findingsForSite(siteId)).filter((f) => f.crmTaskId && f.status !== "resolved").map((f) => [f.checkId, f.crmTaskId]),
          ),
        },
      },
    };
  }

  private async setWatch(c: Scoped, account: Account, caller: ServiceCaller, siteId: number, raw: unknown): Promise<ApiResponse> {
    const site = await c.store.siteForAccount(account.id, siteId);
    if (!site) return notFound("We could not find that website.");
    const p = SetWatch.safeParse(raw ?? {});
    if (!p.success) return invalid("Send on (true or false) and frequency (hourly, daily or weekly).");
    const before = watchSummary(await c.store.watch(siteId));
    const e = await c.watch.configure(account, site, p.data.on, p.data.frequency);
    if (e) return { status: 402, body: { error: "plan_limit", message: e } };
    const after = watchSummary(await c.store.watch(siteId));
    await c.store.audit({ accountId: account.id, actor: `service:${caller.service}`, action: "watch.configure", target: `site:${siteId}`, before, after });
    return { status: 200, body: { watch: after } };
  }

  private async alerts(c: Scoped, account: Account, siteId: number): Promise<ApiResponse> {
    if (!(await c.store.siteForAccount(account.id, siteId))) return notFound("We could not find that website.");
    const rows = await c.store.events(siteId, 50);
    return {
      status: 200,
      body: {
        alerts: rows.map((r) => ({
          id: r.id, kind: r.kind, severity: r.severity, url: r.url, message: r.message, details: r.details ?? {},
          created_at: r.createdAt.toISOString(), acknowledged_at: r.acknowledgedAt?.toISOString() ?? null,
        })),
      },
    };
  }

  private async setPlan(c: Scoped, account: Account, caller: ServiceCaller, raw: unknown): Promise<ApiResponse> {
    const p = SetPlan.safeParse(raw ?? {});
    if (!p.success) return invalid("expires_at must be a date.");
    const pkg = p.data.package ? p.data.package : null;
    const exp = p.data.expires_at ? new Date(p.data.expires_at.includes("T") ? p.data.expires_at : p.data.expires_at.replace(" ", "T") + "Z") : null;
    if (exp && Number.isNaN(exp.getTime())) return invalid("expires_at must be a date.");
    const acct = await c.plans.applyPortalPackage(account, pkg, exp);
    await c.store.audit({
      accountId: account.id, actor: `service:${caller.service}`, action: "plan.portal_package",
      before: { plan: account.plan, package: account.portalPackage }, after: { plan: acct.plan, package: acct.portalPackage },
    });
    return { status: 200, body: { plan: c.plans.plan(acct), package: pkg, allowance: await c.plans.allowance(acct) } };
  }
}

function hasReport(scan: Scan): boolean {
  return (scan.status === "done" || scan.status === "partial") && scan.report !== null;
}
