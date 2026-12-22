/**
 * Public scanner API (the analyzer-dashboard "check my website" page).
 *   - Guests get the free plan: 10 checks per address-hash, grade, Google
 *     numbers and hints only.
 *   - People signed in through Core Identity (Authorization: Bearer <Core
 *     session>, auth/core-user.ts) get their own account; the paid plan comes
 *     from Core (Analyzer subscription or "analyzer.unlimited" entitlement)
 *     and shows the exact faults page by page.
 *
 *   GET  /public/me                          -> signed in?, plan and allowance
 *   POST /public/scans           { url }     -> 202 { token, scan_status, ... }
 *   GET  /public/scans/{token}               -> status, and the report when ready
 *
 * Security:
 *  - the caller's IP is never stored; only an HMAC of it (keyed secret) names the guest account;
 *  - rate limited per IP-hash (5 a minute, 30 a day) on top of the free allowance;
 *  - results are fetched by an unguessable token (uuid v4), not a counting id.
 *  - a signed-in user's report shows the paid view only to that user; anyone
 *    else holding the link sees the free view;
 *  - an expired or revoked Core session is a 401, never a silent guest.
 */
import { createHmac } from "node:crypto";
import { z } from "zod";
import type { CoreUser, CoreUserSource } from "../auth/core-user";
import type { Report } from "../grader/types";
import type { PlanService } from "../service/plans";
import { present } from "../service/presenter";
import type { ScanService } from "../service/scan-service";
import type { Account, GraderStore, Scan } from "../service/store";
import type { ApiResponse } from "./portal-api";

export interface PublicApiDeps {
  /** System-scope store: rate limits, guest account, result-by-token lookups. */
  store: GraderStore;
  /** Services bound to a store (account-scoped inside forAccount). */
  scoped: (store: GraderStore) => { plans: PlanService; scans: ScanService };
  guestSecret: string;
  /** Core Identity for signed-in people; null = guests only. */
  users?: CoreUserSource | null;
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

  async handle(method: string, path: string, ip: string, body: unknown, authorization: string | null = null): Promise<ApiResponse> {
    path = "/" + path.replace(/^\/+|\/+$/g, "");
    let user: CoreUser | null = null;
    if (authorization && this.d.users) {
      user = await this.d.users.user(authorization);
      if (!user) return { status: 401, body: { error: "signed_out", message: "Your sign-in has ended. Please sign in again." } };
    }
    const account = user ? await this.userAccount(user) : null;
    if (method === "GET" && path === "/public/me") return this.me(user, account);
    if (method === "POST" && path === "/public/scans") return this.start(ip, body, account);
    const m = /^\/public\/scans\/([0-9a-fA-F-]{36})$/.exec(path);
    if (method === "GET" && m) return this.result(m[1], account);
    return { status: 404, body: { error: "Not found", message: "There is nothing at this address." } };
  }

  /** The signed-in person's account, with the plan kept in step with Core. */
  private async userAccount(user: CoreUser): Promise<Account> {
    const account = await this.d.store.account(`core-user:${user.id}`, { kind: "individual", source: "standalone" });
    // Keep the email Core has for them, for their Website Watch alerts (sent through Communications).
    const email = user.email.slice(0, 254) || null;
    if (email && account.contactEmail !== email) {
      await this.d.store.updateAccount(account.id, { contactEmail: email });
      account.contactEmail = email;
    }
    if (user.paid) {
      const until = user.paidUntil;
      if (account.plan !== "paid" || account.planSource !== "core" || (account.planExpiresAt?.getTime() ?? 0) !== (until?.getTime() ?? 0)) {
        await this.d.store.updateAccount(account.id, { plan: "paid", planSource: "core", planExpiresAt: until });
        Object.assign(account, { plan: "paid", planSource: "core", planExpiresAt: until });
      }
    } else if (account.planSource === "core" && account.plan === "paid") {
      // Core no longer shows the Analyzer for them: back to free.
      await this.d.store.updateAccount(account.id, { plan: "free", planExpiresAt: null });
      Object.assign(account, { plan: "free", planExpiresAt: null });
    }
    return account;
  }

  private async me(user: CoreUser | null, account: Account | null): Promise<ApiResponse> {
    if (!user || !account) return { status: 200, body: { signed_in: false } };
    const allowance = await this.d.store.forAccount(account.id, (store) => this.d.scoped(store).plans.allowance(account));
    return { status: 200, body: { signed_in: true, email: user.email, first_name: user.firstName, plan: allowance.plan, allowance } };
  }

  private async start(ip: string, raw: unknown, signedIn: Account | null): Promise<ApiResponse> {
    const ref = signedIn ? signedIn.externalRef : this.guestRef(ip);
    for (const [max, windowS] of LIMITS) {
      if (!(await this.d.store.hitRateLimit(`public-scan:${ref}:${windowS}`, max, windowS))) {
        return { status: 429, body: { error: "rate_limited", message: "Too many checks in a short time. Please wait a little and try again." } };
      }
    }
    const p = Body.safeParse(raw ?? {});
    if (!p.success) return { status: 422, body: { error: "bad_address", message: "Please enter your website address, for example www.yourbusiness.co.za" } };

    const account = signedIn ?? (await this.d.store.account(ref, { kind: "individual", source: "standalone" }));
    // The check itself runs where row-level security only shows this guest's rows.
    return this.d.store.forAccount(account.id, async (store) => {
      const c = this.d.scoped(store);
      const r = await c.scans.request(account, p.data.url, "manual", { requestedBy: signedIn ? "core-user" : "guest" });
      if (!r.ok) {
        return { status: r.code === "limit_reached" ? 402 : 422, body: { error: r.code, message: r.error, allowance: await c.plans.allowance(account) } };
      }
      const allowance = await c.plans.allowance(account);
      return this.body(r.scan, allowance, signedIn ? allowance.plan : "free", r.reused ? 200 : 202);
    });
  }

  private async result(token: string, viewer: Account | null): Promise<ApiResponse> {
    const scan = await this.d.store.scanByToken(token);
    if (!scan) return { status: 404, body: { error: "Not found", message: "We could not find that report." } };
    // The unguessable token is the permission here, so this read uses system scope.
    const account = (await this.d.store.accountById(scan.accountId))!;
    const plans = this.d.scoped(this.d.store).plans;
    // The paid view only for the owner, signed in; the link alone gives the free view.
    const owner = viewer !== null && viewer.id === account.id;
    const guestScan = account.externalRef.startsWith("standalone:guest-");
    return this.body(scan, owner || guestScan ? await plans.allowance(account) : null, owner ? plans.plan(account) : "free");
  }

  private body(scan: Scan, allowance: unknown, view: "free" | "paid", status = 200): ApiResponse {
    const base = { token: scan.publicToken, scan_status: scan.status, allowance };
    if ((scan.status === "done" || scan.status === "partial") && scan.report) {
      // Guests see the free view: the exact faults are removed on the server.
      return { status, body: present(scan.report as Report, view, base) };
    }
    const waiting = scan.status === "queued" || scan.status === "running";
    return { status, body: { ...base, message: waiting ? "We are checking the website. This takes about a minute." : scan.error ?? "The check did not finish." } };
  }
}
