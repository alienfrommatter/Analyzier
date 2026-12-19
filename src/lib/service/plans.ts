/**
 * The two Analyzer packages and what each allows.
 *   free  up to N website checks (default 10), Google numbers, the grade
 *         and hints; 5 pages per check; weekly Website Watch on 1 page.
 *   paid  unlimited checks, exact faults page by page, 25 pages per check,
 *         hourly/daily/weekly Website Watch.
 * A client-portal business package unlocks "paid" (applyPortalPackage).
 *
 * Called by: scan-service.ts, watch-service.ts, api/*.
 */
import type { Account, GraderStore } from "./store";

export type Plan = "free" | "paid";
export type Frequency = "hourly" | "daily" | "weekly";

const PAGES: Record<Plan, number> = { free: 5, paid: 25 };
const WATCH: Record<Plan, Frequency[]> = { free: ["weekly"], paid: ["hourly", "daily", "weekly"] };
const WATCH_PAGES: Record<Plan, number> = { free: 1, paid: 10 };

export interface PlanConfig {
  freeScanLimit?: number;
  freeScanPeriod?: "lifetime" | "month";
  portalPaidPackages?: string[];
}

export interface Allowance {
  plan: Plan;
  limit: number | null;
  used: number;
  left: number | null;
  period: "lifetime" | "month" | "unlimited";
}

export const DEFAULT_PAID_PACKAGES = ["business", "business-plus", "business-pro", "ecosystem", "full-service"];

export class PlanService {
  readonly freeLimit: number;
  readonly period: "lifetime" | "month";
  readonly paidPackages: string[];

  constructor(private readonly store: GraderStore, config: PlanConfig = {}) {
    this.freeLimit = Math.max(1, Math.floor(config.freeScanLimit ?? 10));
    this.period = config.freeScanPeriod === "month" ? "month" : "lifetime";
    this.paidPackages = (config.portalPaidPackages ?? DEFAULT_PAID_PACKAGES).map((p) => p.trim().toLowerCase()).filter(Boolean);
  }

  /** The plan in force right now (an expired paid plan counts as free). */
  plan(account: Pick<Account, "plan" | "planExpiresAt">, now = new Date()): Plan {
    if (account.plan !== "paid") return "free";
    return !account.planExpiresAt || account.planExpiresAt > now ? "paid" : "free";
  }

  async allowance(account: Account): Promise<Allowance> {
    const plan = this.plan(account);
    if (plan === "paid") {
      return { plan, limit: null, used: await this.store.countedScans(account.id), left: null, period: "unlimited" };
    }
    const now = new Date();
    const since = this.period === "month" ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)) : null;
    const used = await this.store.countedScans(account.id, since);
    return { plan, limit: this.freeLimit, used, left: Math.max(0, this.freeLimit - used), period: this.period };
  }

  async canScan(account: Account): Promise<boolean> {
    const a = await this.allowance(account);
    return a.left === null || a.left > 0;
  }

  pagesPerScan(plan: Plan): number {
    return PAGES[plan] ?? PAGES.free;
  }

  watchFrequencies(plan: Plan): Frequency[] {
    return WATCH[plan] ?? WATCH.free;
  }

  watchPages(plan: Plan): number {
    return WATCH_PAGES[plan] ?? WATCH_PAGES.free;
  }

  /**
   * The client portal tells us which package an organisation has. A business
   * package unlocks paid; anything else drops a portal-granted plan back to
   * free. A plan bought directly from the Analyzer is never removed here.
   */
  async applyPortalPackage(account: Account, pkg: string | null, expiresAt: Date | null = null): Promise<Account> {
    const p = pkg === null ? null : pkg.trim().toLowerCase().slice(0, 64);
    if (p !== null && this.paidPackages.includes(p)) {
      await this.store.updateAccount(account.id, { plan: "paid", planSource: "portal_package", portalPackage: p, planExpiresAt: expiresAt });
    } else if (account.planSource === "portal_package" || account.plan !== "paid") {
      await this.store.updateAccount(account.id, { plan: "free", planSource: "portal_package", portalPackage: p, planExpiresAt: null });
    } else {
      await this.store.updateAccount(account.id, { portalPackage: p });
    }
    return (await this.store.accountById(account.id))!;
  }

  /** For billing, when someone buys (or cancels) the Analyzer package directly. */
  async setAnalyzerSubscription(account: Account, active: boolean, expiresAt: Date | null = null): Promise<Account> {
    if (active) {
      await this.store.updateAccount(account.id, { plan: "paid", planSource: "analyzer", planExpiresAt: expiresAt });
    } else if (account.planSource === "analyzer") {
      await this.store.updateAccount(account.id, { plan: "free", planExpiresAt: null });
    }
    return (await this.store.accountById(account.id))!;
  }
}
