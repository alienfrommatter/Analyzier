/**
 * All database reads/writes for website grading: accounts (and their plan),
 * sites, scans, findings, Website Watch and watch alerts.
 *
 * Called by: plans.ts, scan-service.ts, watch-service.ts, api/portal-api.ts,
 * api/standalone.ts.
 * Security: Drizzle always sends parameterised queries. Every read a client
 * can trigger is scoped by account id: callers pass the account they have
 * authenticated, never an id taken from the request alone.
 */
import { and, asc, count, desc, eq, gte, ilike, inArray, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/client";
import { accounts, auditLog, findingEvents, findings, rateLimits, scans, sites, watchEvents, watches, type Account, type Finding, type FindingEvent, type Scan, type Site, type Watch, type WatchEvent } from "../db/schema";
import type { Report } from "../grader/types";

export type { Account, Finding, FindingEvent, Scan, Site, Watch, WatchEvent };

export type NewFinding = Pick<Finding, "accountId" | "siteId" | "checkId" | "area" | "label" | "severity" | "firstScanId" | "lastSeenScanId" | "rulesVersion" | "scopePages" | "firstSeenAt" | "lastSeenAt">;
export type FindingUpdate = Partial<Pick<Finding, "area" | "label" | "severity" | "status" | "lastSeenScanId" | "resolvedScanId" | "rulesVersion" | "scopePages" | "timesSeen" | "timesReopened" | "lastSeenAt" | "resolvedAt">>;

/** Staff list filters (all optional). Dates are inclusive days, matched on last activity. */
export interface FindingFilter {
  status?: string;
  severity?: string;
  area?: string;
  search?: string;
  siteId?: number;
  from?: Date;
  to?: Date;
  limit?: number;
  offset?: number;
}

export interface FindingRow extends Finding {
  host: string;
  siteUrl: string;
  accountRef: string;
  accountName: string | null;
}
/** auto_publish: AWEN published the website again (DECISION-008 §2.18: checked on every publish). */
export type ScanTrigger = "manual" | "api" | "auto_first" | "auto_publish";
export type ScanStatus = "queued" | "running" | "done" | "partial" | "failed" | "blocked" | "timed_out";
/** Scans that hold (or used) a place in the free allowance. Queued/running count too,
 *  so sending many requests at once cannot get past the limit (blueprint 14 §11.2). */
const USING_ALLOWANCE: ScanStatus[] = ["queued", "running", "done", "partial"];
/** Finished scans with a usable report. */
const HAS_REPORT: ScanStatus[] = ["done", "partial"];
/** Finished states: only these are ever deleted by retention. */
const FINISHED: ScanStatus[] = ["done", "partial", "failed", "blocked", "timed_out"];

/** What one retention run deleted. */
export interface RetentionResult {
  checks: number;
  alerts: number;
  findingHistory: number;
  findings: number;
  /** Deleted checks that had used the free allowance, now remembered on their accounts. */
  freeChecksRemembered: number;
}

/** Same site whether or not the address has "www.". */
export function siteHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, "");
}

export interface NewScan {
  siteId: number;
  accountId: number;
  trigger: ScanTrigger;
  counts: boolean;
  plan: string;
  status: ScanStatus;
  requestedUrl?: string | null;
  requestedBy?: string | null;
  rulesVersion?: string | null;
  points?: number | null;
  grade?: string | null;
  report?: Report | null;
  error?: string | null;
  createdAt?: Date;
}

export type ScanUpdate = Partial<Pick<Scan, "status" | "countsTowardLimit" | "points" | "grade" | "report" | "error" | "rulesVersion" | "startedAt" | "finishedAt">>;

export type AccountUpdate = Partial<Pick<Account, "kind" | "displayName" | "contactEmail" | "plan" | "planSource" | "portalPackage" | "planExpiresAt" | "widgetActivatedAt">>;
export type WatchUpdate = Partial<Pick<Watch, "enabled" | "frequency" | "nextRunAt" | "lastRunAt" | "lastStatus" | "baseline">>;

export interface StoreOptions {
  /** Pool used for account-scoped work (production: the tenant pool). */
  tenantDb?: Db;
  /** Tests only: switch to this non-superuser role inside forAccount so RLS applies. */
  tenantRole?: string;
}

export class GraderStore {
  /** Set on a store created by forAccount: work to run once its transaction commits. */
  private hooks: (() => Promise<void>)[] | null = null;

  constructor(private readonly db: Db, private readonly opts: StoreOptions = {}) {}

  /**
   * Runs `fn` in one transaction where row-level security only shows this
   * account's rows (drizzle/0001). Use for all customer-facing work, so a
   * query that forgot its account filter still cannot leak another tenant.
   * Work registered with afterCommit (e.g. queue jobs) runs after commit.
   */
  async forAccount<T>(accountId: number, fn: (store: GraderStore) => Promise<T>): Promise<T> {
    if (!Number.isSafeInteger(accountId) || accountId <= 0) throw new Error("bad account id");
    const hooks: (() => Promise<void>)[] = [];
    const result = await (this.opts.tenantDb ?? this.db).transaction(async (tx) => {
      const role = this.opts.tenantRole;
      if (role) {
        if (!/^[a-z_][a-z0-9_]*$/.test(role)) throw new Error("bad role name");
        await tx.execute(sql.raw(`set local role ${role}`));
      }
      // Clear any system scope on this connection, then set the account (both local to the transaction).
      await tx.execute(sql`select set_config('app.scope', '', true), set_config('app.account_id', ${String(accountId)}, true)`);
      const scoped = new GraderStore(tx as unknown as Db);
      scoped.hooks = hooks;
      return fn(scoped);
    });
    for (const h of hooks) await h();
    return result;
  }

  /** Runs `fn` after the surrounding forAccount transaction commits (immediately when not in one). */
  async afterCommit(fn: () => Promise<void>): Promise<void> {
    if (this.hooks) this.hooks.push(fn);
    else await fn();
  }

  // ---------------------------------------------------------- accounts

  /** Finds or creates the account for an external reference like "org:<id>". */
  async account(externalRef: string, defaults: { kind?: string; source?: string; displayName?: string } = {}): Promise<Account> {
    await this.db
      .insert(accounts)
      .values({
        externalRef,
        kind: defaults.kind === "business" ? "business" : "individual",
        source: (defaults.source ?? "standalone").slice(0, 32),
        displayName: defaults.displayName?.slice(0, 191) ?? null,
      })
      .onConflictDoNothing({ target: accounts.externalRef }); // safe under concurrent first requests
    const [row] = await this.db.select().from(accounts).where(eq(accounts.externalRef, externalRef));
    return row;
  }

  async accountById(id: number): Promise<Account | null> {
    const [row] = await this.db.select().from(accounts).where(eq(accounts.id, id));
    return row ?? null;
  }

  async updateAccount(id: number, fields: AccountUpdate): Promise<void> {
    if (!Object.keys(fields).length) return;
    await this.db.update(accounts).set({ ...fields, updatedAt: new Date() }).where(eq(accounts.id, id));
  }

  // ------------------------------------------------------------- sites

  async site(accountId: number, url: string, via = "manual", externalSiteRef: string | null = null): Promise<Site> {
    const host = siteHost(new URL(url).hostname);
    await this.db
      .insert(sites)
      .values({ accountId, url: url.slice(0, 2048), host, createdVia: via.slice(0, 32), externalSiteRef })
      .onConflictDoNothing({ target: [sites.accountId, sites.host] });
    return (await this.siteByHost(accountId, host))!;
  }

  async siteByHost(accountId: number, host: string): Promise<Site | null> {
    const [row] = await this.db.select().from(sites).where(and(eq(sites.accountId, accountId), eq(sites.host, siteHost(host))));
    return row ?? null;
  }

  async siteForAccount(accountId: number, siteId: number): Promise<Site | null> {
    const [row] = await this.db.select().from(sites).where(and(eq(sites.id, siteId), eq(sites.accountId, accountId)));
    return row ?? null;
  }

  /** Internal use only (watch runner): not scoped to an account. */
  async siteById(siteId: number): Promise<Site | null> {
    const [row] = await this.db.select().from(sites).where(eq(sites.id, siteId));
    return row ?? null;
  }

  sites(accountId: number): Promise<Site[]> {
    return this.db.select().from(sites).where(eq(sites.accountId, accountId)).orderBy(asc(sites.id));
  }

  // ------------------------------------------------------------- scans

  async saveScan(s: NewScan): Promise<Scan> {
    const [row] = await this.db
      .insert(scans)
      .values({
        siteId: s.siteId,
        accountId: s.accountId,
        trigger: s.trigger,
        countsTowardLimit: s.counts,
        planAtScan: s.plan,
        status: s.status,
        requestedUrl: s.requestedUrl?.slice(0, 2048) ?? null,
        requestedBy: s.requestedBy?.slice(0, 64) ?? null,
        rulesVersion: s.rulesVersion ?? null,
        points: s.points ?? null,
        grade: s.grade ?? null,
        report: s.report ?? null,
        error: s.error ? s.error.slice(0, 500) : null,
        createdAt: s.createdAt ?? new Date(),
      })
      .returning();
    return row;
  }

  async updateScan(id: number, f: ScanUpdate): Promise<void> {
    if (f.error) f = { ...f, error: f.error.slice(0, 500) };
    await this.db.update(scans).set(f).where(eq(scans.id, id));
  }

  /** Internal use only (worker): not scoped to an account. */
  async scanById(id: number): Promise<Scan | null> {
    const [row] = await this.db.select().from(scans).where(eq(scans.id, id));
    return row ?? null;
  }

  /** Public (guest) result link: the token is the secret, nothing else is accepted. */
  async scanByToken(token: string): Promise<Scan | null> {
    if (!/^[0-9a-f-]{36}$/i.test(token)) return null;
    const [row] = await this.db.select().from(scans).where(eq(scans.publicToken, token.toLowerCase()));
    return row ?? null;
  }

  /** Scans that use up the free allowance, optionally since a date. */
  async countedScans(accountId: number, since: Date | null = null): Promise<number> {
    const conds = [eq(scans.accountId, accountId), eq(scans.countsTowardLimit, true), inArray(scans.status, USING_ALLOWANCE)];
    if (since) conds.push(gte(scans.createdAt, since));
    const [row] = await this.db.select({ n: sql<number>`count(*)::int` }).from(scans).where(and(...conds));
    let n = Number(row?.n ?? 0);
    // Lifetime counts include checks the retention clean-up deleted, so deleting never refunds them.
    // (A "since" window starts within the last month, long after anything retention deletes.)
    if (!since) {
      const [a] = await this.db.select({ e: accounts.expiredCountedScans }).from(accounts).where(eq(accounts.id, accountId));
      n += Number(a?.e ?? 0);
    }
    return n;
  }

  // --------------------------------------------------------- retention

  /**
   * Deletes results older than `cutoff` (DECISION-008 §2.13: kept 2 years):
   * finished checks with their reports, Website Watch alerts, finding history,
   * and findings neither seen nor fixed since. Checks that used the free
   * allowance are first added to their account's expiredCountedScans, in the
   * same transaction, so the allowance never goes back up. Checks still
   * queued or running are left alone. Works in batches so no transaction holds
   * many rows. Needs system scope (the worker's connection).
   * Not touched: accounts, websites and their Watch settings, and the audit log.
   */
  async purgeOlderThan(cutoff: Date, batch = 1000): Promise<RetentionResult> {
    if (!(cutoff instanceof Date) || Number.isNaN(cutoff.getTime())) throw new Error("bad cutoff");
    if (cutoff.getTime() > Date.now() - 30 * 86_400_000) throw new Error("retention cutoff must be at least 30 days ago");
    const out: RetentionResult = { checks: 0, alerts: 0, findingHistory: 0, findings: 0, freeChecksRemembered: 0 };

    for (;;) {
      const done = await this.db.transaction(async (tx) => {
        const old = await tx
          .select({ id: scans.id, accountId: scans.accountId, counted: scans.countsTowardLimit, status: scans.status })
          .from(scans)
          .where(and(sql`${scans.createdAt} < ${cutoff}`, inArray(scans.status, FINISHED)))
          .orderBy(asc(scans.id))
          .limit(batch)
          .for("update", { skipLocked: true });
        if (!old.length) return true;
        const perAccount = new Map<number, number>();
        for (const r of old) {
          if (r.counted && (USING_ALLOWANCE as string[]).includes(r.status)) perAccount.set(r.accountId, (perAccount.get(r.accountId) ?? 0) + 1);
        }
        for (const [accountId, n] of perAccount) {
          await tx.update(accounts).set({ expiredCountedScans: sql`${accounts.expiredCountedScans} + ${n}` }).where(eq(accounts.id, accountId));
          out.freeChecksRemembered += n;
        }
        await tx.delete(scans).where(inArray(scans.id, old.map((r) => r.id)));
        out.checks += old.length;
        return old.length < batch;
      });
      if (done) break;
    }

    const sweep = async (table: string, where: SQL): Promise<number> => {
      let total = 0;
      for (;;) {
        const r = await this.db.execute(sql`delete from ${sql.identifier(table)} where id in (select id from ${sql.identifier(table)} where ${where} limit ${batch})`);
        const n = Number((r as { rowCount?: number | null }).rowCount ?? (r as { affectedRows?: number }).affectedRows ?? 0);
        total += n;
        if (n < batch) return total;
      }
    };
    out.alerts = await sweep("grader_watch_events", sql`created_at < ${cutoff}`);
    out.findingHistory = await sweep("grader_finding_events", sql`created_at < ${cutoff}`);
    out.findings = await sweep("grader_findings", sql`greatest(last_seen_at, coalesce(resolved_at, last_seen_at)) < ${cutoff}`);
    return out;
  }

  /** Latest finished scan with a report (done or partial). */
  async latestScan(siteId: number): Promise<Scan | null> {
    const [row] = await this.db
      .select()
      .from(scans)
      .where(and(eq(scans.siteId, siteId), inArray(scans.status, HAS_REPORT)))
      .orderBy(desc(scans.id))
      .limit(1);
    return row ?? null;
  }

  /** Newest scan of any status (used to avoid starting a second check while one runs). */
  async newestScan(siteId: number): Promise<Scan | null> {
    const [row] = await this.db.select().from(scans).where(eq(scans.siteId, siteId)).orderBy(desc(scans.id)).limit(1);
    return row ?? null;
  }

  async scanForAccount(accountId: number, scanId: number): Promise<Scan | null> {
    const [row] = await this.db.select().from(scans).where(and(eq(scans.id, scanId), eq(scans.accountId, accountId)));
    return row ?? null;
  }

  /** Grade history for trend charts (no report bodies). */
  history(siteId: number, limit = 30) {
    return this.db
      .select({ id: scans.id, trigger: scans.trigger, points: scans.points, grade: scans.grade, status: scans.status, createdAt: scans.createdAt })
      .from(scans)
      .where(and(eq(scans.siteId, siteId), inArray(scans.status, HAS_REPORT)))
      .orderBy(desc(scans.id))
      .limit(Math.max(1, Math.min(200, limit)));
  }

  // ------------------------------------------------------------- watch

  async watch(siteId: number): Promise<Watch | null> {
    const [row] = await this.db.select().from(watches).where(eq(watches.siteId, siteId));
    return row ?? null;
  }

  /** Creates or updates; fields left out keep their current value. */
  async saveWatch(siteId: number, f: WatchUpdate): Promise<void> {
    const now = new Date();
    await this.db
      .insert(watches)
      .values({ siteId, enabled: false, frequency: "daily", ...f, updatedAt: now })
      .onConflictDoUpdate({ target: watches.siteId, set: { ...f, updatedAt: now } });
  }

  /** Site ids whose watch is on and due, oldest first. */
  async dueWatches(now: Date, limit = 50): Promise<number[]> {
    const rows = await this.db
      .select({ siteId: watches.siteId })
      .from(watches)
      .where(and(eq(watches.enabled, true), or(isNull(watches.nextRunAt), lte(watches.nextRunAt, now))))
      .orderBy(sql`${watches.nextRunAt} asc nulls first`)
      .limit(Math.max(1, Math.min(500, limit)));
    return rows.map((r) => r.siteId);
  }

  async addEvent(siteId: number, kind: string, severity: string, message: string, url: string | null = null, details: Record<string, unknown> = {}): Promise<number> {
    const [row] = await this.db.insert(watchEvents).values({
      siteId,
      kind: kind.slice(0, 24),
      severity,
      url: url ? url.slice(0, 2048) : null,
      message: message.slice(0, 500),
      details: Object.keys(details).length ? details : null,
    }).returning({ id: watchEvents.id });
    return Number(row.id);
  }

  events(siteId: number, limit = 20): Promise<WatchEvent[]> {
    return this.db
      .select()
      .from(watchEvents)
      .where(eq(watchEvents.siteId, siteId))
      .orderBy(desc(watchEvents.id))
      .limit(Math.max(1, Math.min(200, limit)));
  }

  // ---------------------------------------------------------- findings

  async findingsForSite(siteId: number): Promise<Finding[]> {
    return this.db.select().from(findings).where(eq(findings.siteId, siteId));
  }

  async insertFinding(f: NewFinding): Promise<Finding> {
    const [row] = await this.db.insert(findings).values(f).returning();
    return row;
  }

  /**
   * Claim a finding for making its CRM task. True only for one caller: not yet
   * linked and not being made (a claim older than staleBefore is taken over,
   * for a request that died half way).
   */
  async claimCrmTask(findingId: number, staleBefore: Date): Promise<boolean> {
    const rows = await this.db
      .update(findings)
      .set({ crmTaskState: "creating", crmTaskAt: new Date() })
      .where(and(eq(findings.id, findingId), isNull(findings.crmTaskId),
        or(isNull(findings.crmTaskState), and(eq(findings.crmTaskState, "creating"), lte(findings.crmTaskAt, staleBefore)))))
      .returning({ id: findings.id });
    return rows.length === 1;
  }

  async linkCrmTask(findingId: number, taskId: string | null): Promise<void> {
    await this.db.update(findings)
      .set(taskId ? { crmTaskId: taskId.slice(0, 64), crmTaskState: "linked", crmTaskAt: new Date() } : { crmTaskState: null, crmTaskAt: null })
      .where(eq(findings.id, findingId));
  }

  async updateFinding(id: number, f: FindingUpdate): Promise<void> {
    await this.db.update(findings).set({ ...f, updatedAt: new Date() }).where(eq(findings.id, id));
  }

  async addFindingEvent(e: { findingId: number; accountId: number; scanId: number; kind: string; severity: string; rulesVersion: string }): Promise<void> {
    await this.db.insert(findingEvents).values(e);
  }

  async findingEventsFor(findingId: number, limit = 100): Promise<FindingEvent[]> {
    return this.db.select().from(findingEvents).where(eq(findingEvents.findingId, findingId)).orderBy(desc(findingEvents.id)).limit(Math.max(1, Math.min(500, limit)));
  }

  private findingWhere(f: FindingFilter): SQL | undefined {
    const parts: (SQL | undefined)[] = [];
    if (f.status === "unresolved") parts.push(inArray(findings.status, ["open", "reopened"]));
    else if (f.status) parts.push(eq(findings.status, f.status));
    if (f.severity) parts.push(eq(findings.severity, f.severity));
    if (f.area) parts.push(eq(findings.area, f.area));
    if (f.siteId) parts.push(eq(findings.siteId, f.siteId));
    if (f.from) parts.push(gte(findings.lastSeenAt, f.from));
    if (f.to) parts.push(lte(findings.lastSeenAt, f.to));
    if (f.search) {
      // Literal match: escape LIKE wildcards in what staff typed.
      const q = `%${f.search.replace(/[\\%_]/g, (c) => "\\" + c)}%`;
      parts.push(or(ilike(sites.host, q), ilike(findings.label, q), ilike(findings.checkId, q), ilike(accounts.displayName, q)));
    }
    return parts.length ? and(...parts) : undefined;
  }

  /** Staff view across all accounts (system scope only: RLS hides the rest otherwise). */
  async listFindings(f: FindingFilter): Promise<{ rows: FindingRow[]; total: number }> {
    const where = this.findingWhere(f);
    const base = () =>
      this.db
        .select({ finding: findings, host: sites.host, siteUrl: sites.url, accountRef: accounts.externalRef, accountName: accounts.displayName })
        .from(findings)
        .innerJoin(sites, eq(sites.id, findings.siteId))
        .innerJoin(accounts, eq(accounts.id, findings.accountId))
        .where(where);
    const severityOrder = sql`case ${findings.severity} when 'critical' then 0 when 'high' then 1 when 'medium' then 2 else 3 end`;
    const rows = await base()
      .orderBy(severityOrder, desc(findings.lastSeenAt), desc(findings.id))
      .limit(Math.max(1, Math.min(200, f.limit ?? 50)))
      .offset(Math.max(0, f.offset ?? 0));
    const [{ n }] = await this.db
      .select({ n: count() })
      .from(findings)
      .innerJoin(sites, eq(sites.id, findings.siteId))
      .innerJoin(accounts, eq(accounts.id, findings.accountId))
      .where(where);
    return { rows: rows.map((r) => ({ ...r.finding, host: r.host, siteUrl: r.siteUrl, accountRef: r.accountRef, accountName: r.accountName })), total: Number(n) };
  }

  /** Totals by status and by severity of unresolved findings (for the staff filters). */
  async findingTotals(): Promise<{ status: Record<string, number>; severity: Record<string, number> }> {
    const byStatus = await this.db.select({ k: findings.status, n: count() }).from(findings).groupBy(findings.status);
    const bySeverity = await this.db
      .select({ k: findings.severity, n: count() })
      .from(findings)
      .where(inArray(findings.status, ["open", "reopened"]))
      .groupBy(findings.severity);
    const toMap = (rows: { k: string; n: number }[]) => Object.fromEntries(rows.map((r) => [r.k, Number(r.n)]));
    return { status: toMap(byStatus), severity: toMap(bySeverity) };
  }

  async findingById(id: number): Promise<FindingRow | null> {
    const [r] = await this.db
      .select({ finding: findings, host: sites.host, siteUrl: sites.url, accountRef: accounts.externalRef, accountName: accounts.displayName })
      .from(findings)
      .innerJoin(sites, eq(sites.id, findings.siteId))
      .innerJoin(accounts, eq(accounts.id, findings.accountId))
      .where(eq(findings.id, id));
    return r ? { ...r.finding, host: r.host, siteUrl: r.siteUrl, accountRef: r.accountRef, accountName: r.accountName } : null;
  }

  // ------------------------------------------------------- audit + limits

  /** Records a consequential action (who, what, when, before/after). */
  async audit(e: { accountId?: number | null; actor: string; action: string; target?: string | null; before?: unknown; after?: unknown }): Promise<void> {
    await this.db.insert(auditLog).values({
      accountId: e.accountId ?? null,
      actor: e.actor.slice(0, 96),
      action: e.action.slice(0, 48),
      target: e.target?.slice(0, 191) ?? null,
      before: e.before ?? null,
      after: e.after ?? null,
    });
  }

  /**
   * Counts one hit in a fixed time window and says whether it is allowed.
   * Atomic upsert, so parallel requests on several servers are counted once each.
   */
  async hitRateLimit(bucket: string, max: number, windowSeconds: number, now = new Date()): Promise<boolean> {
    const start = new Date(Math.floor(now.getTime() / (windowSeconds * 1000)) * windowSeconds * 1000);
    const [row] = await this.db
      .insert(rateLimits)
      .values({ bucket: bucket.slice(0, 191), windowStart: start, hits: 1 })
      .onConflictDoUpdate({ target: [rateLimits.bucket, rateLimits.windowStart], set: { hits: sql`${rateLimits.hits} + 1` } })
      .returning({ hits: rateLimits.hits });
    // Old windows are cleared now and then; cheap and keeps the table small.
    if (Math.random() < 0.01) await this.db.delete(rateLimits).where(lte(rateLimits.windowStart, new Date(now.getTime() - 86_400_000)));
    return row.hits <= max;
  }
}
