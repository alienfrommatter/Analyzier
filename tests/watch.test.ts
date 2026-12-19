import { describe, expect, it } from "vitest";
import { WatchService, type WatchEventOut } from "@/lib/service/watch-service";
import { fakeWeb, goodSite, html, para, services, type Page } from "./helpers";

const B = "https://example.co.za";

async function setup(plan: "free" | "paid" = "free") {
  const pages: Record<string, Page> = goodSite();
  const s = await services(pages);
  let acct = await s.store.account("org:watch");
  if (plan === "paid") acct = await s.plans.setAnalyzerSubscription(acct, true);
  const site = await s.store.site(acct.id, `${B}/`);
  const sent: WatchEventOut[] = [];
  let days: number | null = 90;
  const watch = new WatchService(s.store, s.plans, { fetcher: fakeWeb(pages), notifier: (_site, e) => void sent.push(e), certDays: async () => days });
  return { ...s, acct, site, pages, watch, sent, setDays: (d: number) => (days = d) };
}

describe("Website Watch", () => {
  it("is recommended, not switched on, and free plans may only watch weekly", async () => {
    const { acct, site, watch, store } = await setup();
    expect(await store.watch(site.id)).toBeNull();
    expect(await watch.configure(acct, site, true, "hourly")).toMatch(/Upgrade/);
    expect(await watch.configure(acct, site, true, "weekly")).toBeNull();
  });

  it("first run learns the site; later runs alert once per change", async () => {
    const { acct, site, watch, pages, sent } = await setup();
    await watch.configure(acct, site, true, "weekly");
    expect(await watch.check(site.id)).toEqual([]);

    pages[`${B}/`] = { body: html("Totally new title", para(5)) };
    expect((await watch.check(site.id)).map((e) => e.kind)).toContain("changed");
    expect(await watch.check(site.id)).toEqual([]); // accepted as the new normal
    expect(sent.length).toBe(1);
  });

  it("down, then recovered", async () => {
    const { acct, site, watch, pages, store } = await setup();
    await watch.configure(acct, site, true);
    await watch.check(site.id);
    const ok = pages[`${B}/`];
    pages[`${B}/`] = { status: 0 };
    expect((await watch.check(site.id)).map((e) => [e.kind, e.severity])).toEqual([["down", "critical"]]);
    expect((await store.watch(site.id))?.lastStatus).toBe("problem");
    pages[`${B}/`] = ok;
    expect((await watch.check(site.id)).map((e) => e.kind)).toEqual(["recovered"]);
  });

  it("spam or crypto-miner code appearing is reported as a possible hack", async () => {
    const { acct, site, watch, pages } = await setup();
    await watch.configure(acct, site, true);
    await watch.check(site.id);
    pages[`${B}/`] = { body: html("Example Plumbing", para(40) + `<script src="https://coinhive.com/lib.js"></script>`) };
    const e = await watch.check(site.id);
    expect(e.map((x) => [x.kind, x.severity])).toContainEqual(["tampered", "critical"]);
  });

  it("warns once when the padlock certificate is about to run out", async () => {
    const { acct, site, watch, setDays } = await setup();
    await watch.configure(acct, site, true);
    await watch.check(site.id);
    setDays(2);
    expect((await watch.check(site.id)).map((e) => [e.kind, e.severity])).toEqual([["certificate", "critical"]]);
    expect(await watch.check(site.id)).toEqual([]);
  });

  it("runDue checks only due sites and schedules the next run", async () => {
    const { acct, site, watch, store } = await setup();
    await watch.configure(acct, site, true, "weekly");
    expect(await watch.runDue()).toBe(1);
    const w = await store.watch(site.id);
    expect(w!.nextRunAt!.getTime()).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    expect(await watch.runDue()).toBe(0);
  });
});
