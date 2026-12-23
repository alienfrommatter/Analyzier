import { describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { accounts, findingEvents, findings, scans, watchEvents } from "@/lib/db/schema";
import { services } from "./helpers";

/**
 * Retention (DECISION-008 §2.13): results older than 2 years are deleted daily,
 * newer ones are untouched, and deleting never hands back free checks.
 */
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const TWO_YEARS = 730;

async function setup() {
  const s = await services();
  const account = await s.store.account("org:retention");
  const site = await s.store.site(account.id, "https://example.co.za/");
  const scan = async (status: string, ageDays: number, counts = true) => {
    const row = await s.store.saveScan({ accountId: account.id, siteId: site.id, trigger: "manual", counts, plan: "free", status: status as never });
    await s.db.update(scans).set({ createdAt: ago(ageDays) }).where(eq(scans.id, row.id));
    return row.id;
  };
  return { ...s, account, site, scan };
}

const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b);
const ids = async (s: Awaited<ReturnType<typeof setup>>) => sorted((await s.db.select({ id: scans.id }).from(scans)).map((r) => r.id));

describe("retention: results older than the period are deleted", () => {
  it("deletes finished checks older than the cutoff and keeps newer and unfinished ones", async () => {
    const s = await setup();
    await s.scan("done", 800);
    await s.scan("failed", 800);
    const oldQueued = await s.scan("queued", 800); // stuck, but never deleted while unfinished
    const edge = await s.scan("done", TWO_YEARS - 1);
    const recent = await s.scan("partial", 10);

    const r = await s.store.purgeOlderThan(ago(TWO_YEARS));
    expect(r.checks).toBe(2);
    expect(await ids(s)).toEqual(sorted([oldQueued, edge, recent]));
  });

  it("never hands back free checks: deleted checks that counted are remembered", async () => {
    const s = await setup();
    for (let i = 0; i < 4; i++) await s.scan("done", 800); // counted
    await s.scan("failed", 800); // never counted
    await s.scan("done", 800, false); // the free automatic first check: never counted
    await s.scan("done", 5); // counted, recent

    const before = await s.plans.allowance(s.account);
    expect(before.used).toBe(5);
    const r = await s.store.purgeOlderThan(ago(TWO_YEARS));
    expect(r).toMatchObject({ checks: 6, freeChecksRemembered: 4 });
    const after = await s.plans.allowance(s.account);
    expect(after.used).toBe(5);
    expect(after.left).toBe(before.left);

    // Running it again deletes nothing and counts nothing twice.
    expect(await s.store.purgeOlderThan(ago(TWO_YEARS))).toMatchObject({ checks: 0, freeChecksRemembered: 0 });
    expect((await s.plans.allowance(s.account)).used).toBe(5);
  });

  it("works in batches without losing or double-counting any", async () => {
    const s = await setup();
    for (let i = 0; i < 7; i++) await s.scan("done", 900);
    const keep = await s.scan("done", 1);
    const r = await s.store.purgeOlderThan(ago(TWO_YEARS), 3);
    expect(r).toMatchObject({ checks: 7, freeChecksRemembered: 7 });
    expect(await ids(s)).toEqual([keep]);
    const [a] = await s.db.select({ e: accounts.expiredCountedScans }).from(accounts).where(eq(accounts.id, s.account.id));
    expect(a.e).toBe(7);
  });

  it("deletes old Watch alerts and finding history, and findings neither seen nor fixed since", async () => {
    const s = await setup();
    const scanId = await s.scan("done", 5);
    const oldAlert = await s.store.addEvent(s.site.id, "down", "high", "The website did not answer.");
    const newAlert = await s.store.addEvent(s.site.id, "down", "high", "The website did not answer.");
    await s.db.update(watchEvents).set({ createdAt: ago(800) }).where(eq(watchEvents.id, oldAlert));

    const finding = async (checkId: string, lastSeenDays: number, resolvedDays: number | null) => {
      const f = await s.store.insertFinding({
        accountId: s.account.id, siteId: s.site.id, checkId, area: "seo", label: checkId, severity: "high",
        firstScanId: scanId, lastSeenScanId: scanId, rulesVersion: "2026.12.4", scopePages: 5,
        firstSeenAt: ago(Math.max(lastSeenDays, 900)), lastSeenAt: ago(lastSeenDays),
      });
      if (resolvedDays !== null) await s.db.update(findings).set({ status: "resolved", resolvedAt: ago(resolvedDays) }).where(eq(findings.id, f.id));
      return f.id;
    };
    await finding("old.gone", 800, null); // last seen 800 days ago: deleted
    await finding("old.fixed", 900, 800); // fixed 800 days ago: deleted
    const fixedRecently = await finding("fixed.recently", 900, 100); // fixed within 2 years: kept
    const open = await finding("still.open", 3, null);

    for (const [id, days] of [[open, 800], [open, 2], [fixedRecently, 100]] as const) {
      await s.store.addFindingEvent({ findingId: id, accountId: s.account.id, scanId, kind: "opened", severity: "high", rulesVersion: "2026.12.4" });
      await s.db.execute(sql`update grader_finding_events set created_at = ${ago(days)} where id = (select max(id) from grader_finding_events)`);
    }

    const r = await s.store.purgeOlderThan(ago(TWO_YEARS));
    expect(r).toMatchObject({ alerts: 1, findingHistory: 1, findings: 2 });
    expect((await s.db.select({ id: watchEvents.id }).from(watchEvents)).map((x) => x.id)).toEqual([newAlert]);
    expect(sorted((await s.db.select({ id: findings.id }).from(findings)).map((x) => x.id))).toEqual(sorted([fixedRecently, open]));
    expect((await s.db.select({ id: findingEvents.id }).from(findingEvents)).length).toBe(2);
  });

  it("runs under row-level security as the app account: deletes with system scope, nothing without it", async () => {
    const s = await setup();
    await s.scan("done", 800);
    const recent = await s.scan("done", 1);
    const asApp = async (scope: string) => {
      await s.db.execute(sql`select set_config('app.scope', ${scope}, false), set_config('app.account_id', '', false)`);
      await s.db.execute(sql.raw("set role analyzer_app"));
      try {
        return await s.store.purgeOlderThan(ago(TWO_YEARS));
      } finally {
        await s.db.execute(sql.raw("reset role"));
        await s.db.execute(sql`select set_config('app.scope', '', false)`);
      }
    };
    // Without system scope the database shows the clean-up nothing, so it deletes nothing.
    expect(await asApp("")).toMatchObject({ checks: 0 });
    expect((await ids(s)).length).toBe(2);
    // With it (the worker's connection), the old check goes and the allowance is remembered.
    expect(await asApp("system")).toMatchObject({ checks: 1, freeChecksRemembered: 1 });
    expect(await ids(s)).toEqual([recent]);
    expect((await s.plans.allowance(s.account)).used).toBe(2);
  });

  it("refuses a cutoff less than 30 days ago, so a bad setting cannot wipe recent results", async () => {
    const s = await setup();
    await s.scan("done", 1);
    await expect(s.store.purgeOlderThan(ago(5))).rejects.toThrow(/30 days/);
    await expect(s.store.purgeOlderThan(new Date(Number.NaN))).rejects.toThrow(/cutoff/);
    expect((await ids(s)).length).toBe(1);
  });
});
