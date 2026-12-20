/**
 * Public scanner API for people who are not signed in (the analyzer-dashboard
 * "check my website" page). Guests get the free plan: 10 checks per
 * address-hash, grade, Google numbers and hints only.
 *
 *   POST /public/scans           { url }     -> 202 { token, scan_status, ... }
 *   GET  /public/scans/{token}               -> status, and the report when ready
 *
 * Security:
 *  - the caller's IP is never stored; only an HMAC of it (keyed secret) names the guest account;
 *  - rate limited per IP-hash (5 a minute, 30 a day) on top of the free allowance;
 *  - results are fetched by an unguessable token (uuid v4), not a counting id.
 * Signed-in users will come through Core Identity (not built yet).
 */
import { createHmac } from "node:crypto";
import { z } from "zod";
import type { Report } from "../grader/types";
import type { PlanService } from "../service/plans";
import { present } from "../service/presenter";
import type { ScanService } from "../service/scan-service";
import type { GraderStore, Scan } from "../service/store";
import type { ApiResponse } from "./portal-api";

export interface PublicApiDeps {
  /** System-scope store: rate limits, guest account, result-by-token lookups. */
  store: GraderStore;
  /** Services bound to a store (account-scoped inside forAccount). */
  scoped: (store: GraderStore) => { plans: PlanService; scans: ScanService };
  guestSecret: string;
}

const Body = z.object({ url: z.string().max(2048).default("") });
const LIMITS: [number, number][] = [
  [5, 60],
  [30, 86_400],
];

export class PublicApi {
  constructor(private readonly d: PublicApiDeps) {}

  guestRef(ip: string): string {
    return "standalone:guest-" + createHmac("sha256", this.d.guestSecret).update(ip).digest("hex").slice(0, 32);
  }

  async handle(method: string, path: string, ip: string, body: unknown): Promise<ApiResponse> {
    path = "/" + path.replace(/^\/+|\/+$/g, "");
    if (method === "POST" && path === "/public/scans") return this.start(ip, body);
    const m = /^\/public\/scans\/([0-9a-fA-F-]{36})$/.exec(path);
    if (method === "GET" && m) return this.result(m[1]);
    return { status: 404, body: { error: "Not found", message: "There is nothing at this address." } };
  }

  private async start(ip: string, raw: unknown): Promise<ApiResponse> {
    const ref = this.guestRef(ip);
    for (const [max, windowS] of LIMITS) {
      if (!(await this.d.store.hitRateLimit(`public-scan:${ref}:${windowS}`, max, windowS))) {
        return { status: 429, body: { error: "rate_limited", message: "Too many checks in a short time. Please wait a little and try again." } };
      }
    }
    const p = Body.safeParse(raw ?? {});
    if (!p.success) return { status: 422, body: { error: "bad_address", message: "Please enter your website address, for example www.yourbusiness.co.za" } };

    const account = await this.d.store.account(ref, { kind: "individual", source: "standalone" });
    // The check itself runs where row-level security only shows this guest's rows.
    return this.d.store.forAccount(account.id, async (store) => {
      const c = this.d.scoped(store);
      const r = await c.scans.request(account, p.data.url, "manual", { requestedBy: "guest" });
      if (!r.ok) {
        return { status: r.code === "limit_reached" ? 402 : 422, body: { error: r.code, message: r.error, allowance: await c.plans.allowance(account) } };
      }
      return this.body(r.scan, await c.plans.allowance(account), r.reused ? 200 : 202);
    });
  }

  private async result(token: string): Promise<ApiResponse> {
    const scan = await this.d.store.scanByToken(token);
    if (!scan) return { status: 404, body: { error: "Not found", message: "We could not find that report." } };
    // The unguessable token is the permission here, so this read uses system scope.
    const account = (await this.d.store.accountById(scan.accountId))!;
    return this.body(scan, await this.d.scoped(this.d.store).plans.allowance(account));
  }

  private body(scan: Scan, allowance: unknown, status = 200): ApiResponse {
    const base = { token: scan.publicToken, scan_status: scan.status, allowance };
    if ((scan.status === "done" || scan.status === "partial") && scan.report) {
      // Guests always see the free view: the exact faults are removed on the server.
      return { status, body: present(scan.report as Report, "free", base) };
    }
    const waiting = scan.status === "queued" || scan.status === "running";
    return { status, body: { ...base, message: waiting ? "We are checking the website. This takes about a minute." : scan.error ?? "The check did not finish." } };
  }
}
