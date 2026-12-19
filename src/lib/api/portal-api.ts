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
 *
 * Security: every route needs a Core service token with the right scope;
 * an org-bound token only reaches its own org; every site/scan lookup is
 * scoped to the account (tenant isolation, tested). Inputs pass zod.
 * Auth failures never say why (logged server-side only).
 */
import { z } from "zod";
import { AuthError, type ServiceCaller, type ServiceTokenVerifier } from "../auth/service-token";
import type { PlanService } from "../service/plans";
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
const ORG = /^[A-Za-z0-9_-]{1,64}$/;

export interface ApiResponse {
  status: number;
  body: unknown;
}

export interface PortalApiDeps {
  tokens: ServiceTokenVerifier;
  store: GraderStore;
  plans: PlanService;
  scans: ScanService;
  watch: WatchService;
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
  async handle(method: string, path: string, authorization: string | null, body: unknown, legacy = false): Promise<ApiResponse> {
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

    const account = await this.d.store.account(`org:${org}`, { kind: "business", source: caller.service });
    let s: RegExpExecArray | null;
    if (method === "GET" && rest === "/widget") return { status: 200, body: await this.widget(account) };
    if (method === "POST" && rest === "/activate") return this.activate(account, caller);
    if (method === "GET" && rest === "/sites") return { status: 200, body: { sites: await this.siteList(account), allowance: await this.d.plans.allowance(account) } };
    if (method === "POST" && rest === "/scans") return this.startScan(account, caller, body, legacy);
    if (method === "GET" && (s = /^\/scans\/(\d{1,15})$/.exec(rest))) return this.scanReport(account, Number(s[1]));
    if (method === "GET" && (s = /^\/sites\/(\d{1,15})\/report$/.exec(rest))) return this.siteReport(account, Number(s[1]));
    if (method === "PUT" && (s = /^\/sites\/(\d{1,15})\/watch$/.exec(rest))) return this.setWatch(account, caller, Number(s[1]), body);
    if (method === "GET" && (s = /^\/sites\/(\d{1,15})\/alerts$/.exec(rest))) return this.alerts(account, Number(s[1]));
    if (method === "PUT" && rest === "/plan") return this.setPlan(account, caller, body);
    return notFound();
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
    const account = await this.d.store.account(`org:${b.org}`, { kind: b.kind ?? "business", source: caller.service, displayName: b.display_name });

    let host = "";
    try {
      host = new URL(/^https?:\/\//i.test(b.url) ? b.url : `https://${b.url}`).hostname;
    } catch {
      return invalid("Send the organisation id (org) and the website address (url).");
    }
    const known = await this.d.store.siteByHost(account.id, host);
    if (known && (await this.d.store.latestScan(known.id))) return { status: 200, body: { status: "already_checked", site_id: known.id } };

    const r = await this.d.scans.request(account, b.url, "auto_first", {
      via: `${caller.service}_site_published`, externalSiteRef: b.site_ref ?? null, requestedBy: `service:${caller.service}`,
    });
    if (!r.ok) return { status: 422, body: { error: r.code, message: r.error } };
    await this.d.store.audit({ accountId: account.id, actor: `service:${caller.service}`, action: "scan.auto_first", target: `site:${r.site.id}`, after: { scan_id: r.scan.id } });
    return {
      status: 202,
      body: { status: "scan_started", scan_id: r.scan.id, site_id: r.site.id, message: "We are checking the new website. The result appears in the portal in about a minute." },
    };
  }

  private async widget(account: Account) {
    const sites = await this.d.store.sites(account.id);
    const primary = sites[0] ?? null;
    const latest = primary ? await this.d.store.latestScan(primary.id) : null;
    const w = widget(latest, account.widgetActivatedAt !== null, await this.d.plans.allowance(account), primary ? await this.d.store.watch(primary.id) : null);
    return { ...w, site_id: primary?.id ?? null, site_url: primary?.url ?? null, plan: this.d.plans.plan(account) };
  }

  private async activate(account: Account, caller: ServiceCaller): Promise<ApiResponse> {
    if (account.widgetActivatedAt === null) {
      await this.d.store.updateAccount(account.id, { widgetActivatedAt: new Date() });
      await this.d.store.audit({ accountId: account.id, actor: `service:${caller.service}`, action: "widget.activate" });
    }
    return { status: 200, body: await this.widget((await this.d.store.accountById(account.id))!) };
  }

  private async siteList(account: Account) {
    const out = [];
    for (const s of await this.d.store.sites(account.id)) {
      const [last] = await this.d.store.history(s.id, 1);
      out.push({
        id: s.id, url: s.url, grade: last?.grade ?? null, points: last?.points ?? null,
        checked_at: last?.createdAt.toISOString() ?? null, watch: watchSummary(await this.d.store.watch(s.id)),
      });
    }
    return out;
  }

  private async startScan(account: Account, caller: ServiceCaller, raw: unknown, legacy: boolean): Promise<ApiResponse> {
    const p = StartScan.safeParse(raw ?? {});
    if (!p.success) return invalid("Send the website address (url).");
    const r = await this.d.scans.request(account, p.data.url, "manual", { requestedBy: `service:${caller.service}` });
    if (!r.ok) {
      return { status: r.code === "limit_reached" ? 402 : 422, body: { error: r.code, message: r.error, allowance: await this.d.plans.allowance(account) } };
    }
    if (!r.reused) await this.d.store.audit({ accountId: account.id, actor: `service:${caller.service}`, action: "scan.request", target: `site:${r.site.id}`, after: { scan_id: r.scan.id } });

    // v2 callers (PHP portal) expect the finished report in this response.
    let scan = r.scan;
    if ((p.data.wait ?? legacy) && this.d.waitForScan && !hasReport(scan)) scan = (await this.d.waitForScan(scan.id, 120_000)) ?? scan;
    const fresh = (await this.d.store.accountById(account.id))!;
    return this.scanBody(fresh, scan, r.site.id, hasReport(scan) ? 200 : 202);
  }

  private async scanBody(account: Account, scan: Scan, siteId: number, status = 200): Promise<ApiResponse> {
    const extra = {
      scan_id: scan.id, site_id: siteId, scan_status: scan.status,
      allowance: await this.d.plans.allowance(account), watch: watchSummary(await this.d.store.watch(siteId)),
    };
    if (!hasReport(scan)) {
      const finished = !["queued", "running"].includes(scan.status);
      return { status, body: { ...extra, message: finished ? scan.error ?? "The check did not finish." : "We are checking the website. This takes about a minute." } };
    }
    // Shown at the CURRENT plan: upgrading unlocks the detail of past reports.
    return { status, body: present(scan.report as Report, this.d.plans.plan(account), extra) };
  }

  private async scanReport(account: Account, scanId: number): Promise<ApiResponse> {
    const scan = await this.d.store.scanForAccount(account.id, scanId);
    if (!scan) return notFound("We could not find that report.");
    return this.scanBody(account, scan, scan.siteId);
  }

  private async siteReport(account: Account, siteId: number): Promise<ApiResponse> {
    const site = await this.d.store.siteForAccount(account.id, siteId);
    if (!site) return notFound("We could not find that website.");
    const latest = await this.d.store.latestScan(siteId);
    const plan = this.d.plans.plan(account);
    return {
      status: 200,
      body: {
        site: { id: siteId, url: site.url },
        report: latest ? present(latest.report as Report, plan, { scan_id: latest.id, scan_status: latest.status }) : null,
        history: (await this.d.store.history(siteId, 12)).map((h) => ({ ...h, created_at: h.createdAt.toISOString(), createdAt: undefined })),
        watch: watchSummary(await this.d.store.watch(siteId)),
        watch_options: this.d.plans.watchFrequencies(plan),
        allowance: await this.d.plans.allowance(account),
      },
    };
  }

  private async setWatch(account: Account, caller: ServiceCaller, siteId: number, raw: unknown): Promise<ApiResponse> {
    const site = await this.d.store.siteForAccount(account.id, siteId);
    if (!site) return notFound("We could not find that website.");
    const p = SetWatch.safeParse(raw ?? {});
    if (!p.success) return invalid("Send on (true or false) and frequency (hourly, daily or weekly).");
    const before = watchSummary(await this.d.store.watch(siteId));
    const e = await this.d.watch.configure(account, site, p.data.on, p.data.frequency);
    if (e) return { status: 402, body: { error: "plan_limit", message: e } };
    const after = watchSummary(await this.d.store.watch(siteId));
    await this.d.store.audit({ accountId: account.id, actor: `service:${caller.service}`, action: "watch.configure", target: `site:${siteId}`, before, after });
    return { status: 200, body: { watch: after } };
  }

  private async alerts(account: Account, siteId: number): Promise<ApiResponse> {
    if (!(await this.d.store.siteForAccount(account.id, siteId))) return notFound("We could not find that website.");
    const rows = await this.d.store.events(siteId, 50);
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

  private async setPlan(account: Account, caller: ServiceCaller, raw: unknown): Promise<ApiResponse> {
    const p = SetPlan.safeParse(raw ?? {});
    if (!p.success) return invalid("expires_at must be a date.");
    const pkg = p.data.package ? p.data.package : null;
    const exp = p.data.expires_at ? new Date(p.data.expires_at.includes("T") ? p.data.expires_at : p.data.expires_at.replace(" ", "T") + "Z") : null;
    if (exp && Number.isNaN(exp.getTime())) return invalid("expires_at must be a date.");
    const acct = await this.d.plans.applyPortalPackage(account, pkg, exp);
    await this.d.store.audit({
      accountId: account.id, actor: `service:${caller.service}`, action: "plan.portal_package",
      before: { plan: account.plan, package: account.portalPackage }, after: { plan: acct.plan, package: acct.portalPackage },
    });
    return { status: 200, body: { plan: this.d.plans.plan(acct), package: pkg, allowance: await this.d.plans.allowance(acct) } };
  }
}

function hasReport(scan: Scan): boolean {
  return (scan.status === "done" || scan.status === "partial") && scan.report !== null;
}
