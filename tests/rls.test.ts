/**
 * Row-level security (drizzle/0001): the database itself keeps tenants apart,
 * even if a query forgets its account filter. Runs as the ordinary
 * analyzer_app role (see helpers), as production does.
 */
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { scans as scansTable, sites as sitesTable } from "@/lib/db/schema";
import { services } from "./helpers";

/** Drizzle wraps database errors; the PostgreSQL message is on `cause`. */
async function dbError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "no error";
  } catch (e) {
    return String((e as { cause?: { message?: string } }).cause?.message ?? (e as Error).message);
  }
}

async function twoTenants() {
  const s = await services();
  const a = await s.store.account("org:a");
  const b = await s.store.account("org:b");
  const siteB = await s.store.site(b.id, "https://b-site.co.za/");
  await s.store.saveWatch(siteB.id, { enabled: true });
  await s.store.addEvent(siteB.id, "down", "critical", "Your website is down.");
  const scanB = await s.store.saveScan({ siteId: siteB.id, accountId: b.id, trigger: "manual", counts: true, plan: "free", status: "queued" });
  return { ...s, a, b, siteB, scanB };
}

describe("row-level security", () => {
  it("inside account A's scope, B's rows do not exist, even with unscoped queries", async () => {
    const { store, a, siteB, scanB } = await twoTenants();
    await store.forAccount(a.id, async (st) => {
      expect(await st.siteById(siteB.id)).toBeNull(); // this lookup has no account filter at all
      expect(await st.scanById(scanB.id)).toBeNull();
      expect(await st.watch(siteB.id)).toBeNull();
      expect(await st.events(siteB.id)).toEqual([]);
      expect(await st.accountById(a.id)).not.toBeNull();
      expect(await st.dueWatches(new Date())).toEqual([]);
    });
  });

  it("raw SQL in A's scope sees only A's sites", async () => {
    const { store, db, a } = await twoTenants();
    await store.site(a.id, "https://a-site.co.za/");
    const rows = await db.transaction(async (tx) => {
      await tx.execute(sql`set local role analyzer_app`);
      await tx.execute(sql`select set_config('app.account_id', ${String(a.id)}, true)`);
      return tx.select().from(sitesTable);
    });
    expect(rows.map((r) => r.host)).toEqual(["a-site.co.za"]);
  });

  it("A cannot write rows for B", async () => {
    const { store, a, b, siteB } = await twoTenants();
    expect(await dbError(store.forAccount(a.id, (st) => st.site(b.id, "https://sneaky.co.za/")))).toMatch(/row-level security/i);
    expect(
      await dbError(store.forAccount(a.id, (st) => st.saveScan({ siteId: siteB.id, accountId: b.id, trigger: "manual", counts: true, plan: "free", status: "queued" }))),
    ).toMatch(/row-level security/i);
    await store.forAccount(a.id, (st) => st.updateScan(1, { status: "done" })); // B's scan: silently matches nothing
    const [scan] = await store.forAccount(b.id, async (st) => [await st.scanById(1)]);
    expect(scan?.status).toBe("queued");
  });

  it("with no scope at all, the app role sees nothing (fails closed)", async () => {
    const { db } = await twoTenants();
    const rows = await db.transaction(async (tx) => {
      await tx.execute(sql`set local role analyzer_app`);
      return tx.select().from(scansTable);
    });
    expect(rows).toEqual([]);
  });

  it("system scope (worker) sees every account", async () => {
    const { db } = await twoTenants();
    const rows = await db.transaction(async (tx) => {
      await tx.execute(sql`set local role analyzer_app`);
      await tx.execute(sql`select set_config('app.scope', 'system', true)`);
      return tx.select().from(sitesTable);
    });
    expect(rows.length).toBe(1);
  });

  it("queue jobs are sent only after the scoped transaction commits", async () => {
    const { store, scoped, queue, a } = await twoTenants();
    const seen: number[] = [];
    await store.forAccount(a.id, async (st) => {
      await scoped(st).scans.request(a, "https://a-site.co.za/");
      seen.push(queue.ids.length); // still inside the transaction
    });
    expect(seen).toEqual([0]);
    expect(queue.ids).toHaveLength(1);
  });
});
