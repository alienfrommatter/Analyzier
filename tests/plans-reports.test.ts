import { RULES_VERSION } from "@/lib/grader/grader";
import { describe, expect, it } from "vitest";
import { present, widget, watchSummary, UPGRADE_MESSAGE } from "@/lib/service/presenter";
import type { Report } from "@/lib/grader/types";
import { AREAS } from "@/lib/grader/checks";
import { goodSite, services } from "./helpers";

const B = "https://example.co.za";

describe("scans and the free allowance", () => {
  it("queues a check, the worker finishes it, and it counts toward the 10", async () => {
    const { store, plans, queue, scans } = await services();
    const acct = await store.account("standalone:guest-a");
    const r = await scans.request(acct, "example.co.za");
    expect(r.ok && r.scan.status).toBe("queued");
    expect(queue.ids).toHaveLength(1);
    const done = await scans.run(queue.ids[0]);
    expect(done?.status).toBe("partial"); // no Google key in tests -> partial, not a clean result
    expect(done?.report).toBeTruthy();
    expect((await plans.allowance(acct)).used).toBe(1);
  });

  it("running a finished job again changes nothing (idempotent)", async () => {
    const { store, queue, scans } = await services();
    const acct = await store.account("x");
    await scans.request(acct, B);
    const a = await scans.run(queue.ids[0]);
    const b = await scans.run(queue.ids[0]);
    expect(b?.finishedAt?.getTime()).toBe(a?.finishedAt?.getTime());
  });

  it("joins a check that is already running instead of starting another", async () => {
    const { store, queue, scans } = await services();
    const acct = await store.account("x");
    const a = await scans.request(acct, B);
    const b = await scans.request(acct, "www.example.co.za");
    expect(b.ok && b.reused).toBe(true);
    expect(a.ok && b.ok && a.scan.id === b.scan.id).toBe(true);
    expect(queue.ids).toHaveLength(1);
  });

  it("stops at the free limit; queued checks count, so many requests at once cannot get past it", async () => {
    const pages = goodSite();
    for (const h of ["a", "b", "c"]) pages[`https://${h}.co.za/`] = pages[`${B}/`];
    const { store, scans } = await services(pages, { freeScanLimit: 2 });
    const acct = await store.account("x");
    expect((await scans.request(acct, "a.co.za")).ok).toBe(true);
    expect((await scans.request(acct, "b.co.za")).ok).toBe(true);
    const third = await scans.request(acct, "c.co.za");
    expect(third.ok).toBe(false);
    expect(!third.ok && third.code).toBe("limit_reached");
  });

  it("the automatic first check is a gift and never counts", async () => {
    const { store, plans, queue, scans } = await services();
    const acct = await store.account("org:abc");
    await scans.request(acct, B, "auto_first");
    await scans.run(queue.ids[0]);
    expect((await plans.allowance(acct)).used).toBe(0);
  });

  it("a site that cannot be opened is saved but not counted", async () => {
    const { store, plans, queue, scans } = await services({ [`${B}/`]: { status: 0 } });
    const acct = await store.account("x");
    await scans.request(acct, B);
    const s = await scans.run(queue.ids[0]);
    expect(s?.grade).toBe("F");
    expect((await plans.allowance(acct)).used).toBe(0);
  });

  it("refuses internal addresses up front", async () => {
    const { store, scans, queue } = await services();
    const r = await scans.request(await store.account("x"), "http://127.0.0.1/admin");
    expect(!r.ok && r.code).toBe("bad_address");
    expect(queue.ids).toHaveLength(0);
  });
});

describe("plans", () => {
  it("a portal business package unlocks paid; the portal never removes a directly bought plan", async () => {
    const { store, plans } = await services();
    let a = await store.account("org:1");
    a = await plans.applyPortalPackage(a, "Business-Pro");
    expect(plans.plan(a)).toBe("paid");
    expect((await plans.allowance(a)).left).toBeNull();
    a = await plans.applyPortalPackage(a, "starter");
    expect(plans.plan(a)).toBe("free");

    let b = await store.account("org:2");
    b = await plans.setAnalyzerSubscription(b, true);
    b = await plans.applyPortalPackage(b, null);
    expect(plans.plan(b)).toBe("paid");
  });

  it("an expired paid plan counts as free", async () => {
    const { store, plans } = await services();
    const a = await plans.setAnalyzerSubscription(await store.account("x"), true, new Date(Date.now() - 1000));
    expect(plans.plan(a)).toBe("free");
  });

  it("free and paid limits", async () => {
    const { plans } = await services();
    expect(plans.pagesPerScan("free")).toBe(5);
    expect(plans.pagesPerScan("paid")).toBe(25);
    expect(plans.watchFrequencies("free")).toEqual(["weekly"]);
    expect(plans.watchFrequencies("paid")).toEqual(["hourly", "daily", "weekly"]);
  });
});

describe("what clients see", () => {
  async function report(): Promise<Report> {
    const { store, queue, scans } = await services();
    await scans.request(await store.account("x"), B);
    return (await scans.run(queue.ids[0]))!.report as Report;
  }

  it("free: grade, hints and an upgrade box; the exact faults are removed on the server", async () => {
    const out = present(await report(), "free") as Record<string, any>;
    expect(out.grade).toBeTruthy();
    expect(out.problems.length).toBeGreaterThan(0);
    for (const p of out.problems) {
      expect(p.hint).toBeTruthy();
      expect(p.what_is_wrong).toBeUndefined();
      expect(p.how_to_fix).toBeUndefined();
      expect(p.pages).toBeUndefined();
    }
    expect(out.locked.message).toBe(UPGRADE_MESSAGE);
    expect(out.by_page).toBeUndefined();
  });

  it("areas always come in the same order, even after a database round trip", async () => {
    const r = await report();
    const shuffled = { ...r, areas: Object.fromEntries(Object.entries(r.areas).reverse()) };
    const out = present(shuffled, "free") as Record<string, any>;
    expect(Object.keys(out.areas)[0]).toBe("speed");
    expect(Object.keys(out.areas)).toEqual(Object.keys(AREAS));
  });

  it("every report says which rules graded it and what measured it, on both plans", async () => {
    const r = await report();
    for (const plan of ["free", "paid"] as const) {
      const out = present(r, plan) as Record<string, any>;
      expect(out.provenance).toEqual({
        report_version: r.version,
        rules_version: RULES_VERSION,
        measured_by: { google: r.google.measured, lighthouse_on_our_server: false, real_browser: false },
      });
    }
    // A report stored before the test fields existed reads as "not run", never as missing.
    const old = { ...r, browser_test: undefined, lighthouse_test: undefined } as Report;
    expect((present(old, "free") as Record<string, any>).provenance.measured_by).toEqual({ google: r.google.measured, lighthouse_on_our_server: false, real_browser: false });
  });

  it("paid: what is wrong, how to fix it, page by page with the home page first", async () => {
    const out = present(await report(), "paid") as Record<string, any>;
    expect(out.locked).toBeUndefined();
    expect(out.problems.every((p: any) => "how_to_fix" in p)).toBe(true);
    const names = out.by_page.map((g: any) => g.page);
    const order = names.filter((n: string) => n === "Home page" || n === "Whole website");
    if (order.length === 2) expect(order).toEqual(["Home page", "Whole website"]);
  });

  it("the widget invites the client before activation and recommends Website Watch after", async () => {
    const allowance = { plan: "free" as const, limit: 10, used: 0, left: 10, period: "lifetime" as const };
    expect(widget(null, false, allowance, null)).toMatchObject({ state: "not_activated", headline: "Get a report on your current website standing", button: "Get my report" });
    expect(widget(null, true, allowance, null)).toMatchObject({ state: "no_report", button: "Check my website" });
    expect(watchSummary(null)).toMatchObject({ on: false, recommended: true });
  });
});
