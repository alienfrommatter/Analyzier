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

// ------------------------------------------------- Communications and Monitoring
import { allNotifiers, communicationsNotifier, MonitoringReporter } from "@/lib/service/hivenest-services";

/** Records what would reach a HiveNest service; answers like Communications/Monitoring do. */
function fakeService(answer: (path: string) => Response) {
  const calls: { url: string; key: string | null; body: any }[] = [];
  const send = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), key: new Headers(init.headers).get("X-Service-Principal-Key"), body: JSON.parse(String(init.body)) });
    return answer(new URL(String(url)).pathname);
  }) as typeof fetch;
  return { send, calls };
}
const KEY = "hnsp_0a1b2c3d_" + "k".repeat(64);

describe("Watch alerts through Communications", () => {
  async function standalone(email: string | null) {
    const s = await services(goodSite());
    const acct = await s.store.account("core-user:11111111-2222-4333-8444-555555555555");
    if (email) await s.store.updateAccount(acct.id, { contactEmail: email });
    const site = await s.store.site(acct.id, `${B}/`);
    return { ...s, acct, site };
  }
  const accepted = () => new Response(JSON.stringify({ message: { status: "queued" }, attempt: { outcome: "sent" }, duplicate: false }), { status: 202 });

  it("emails a signed-in person through Communications with a stable idempotency key", async () => {
    const { store, plans, acct, site } = await standalone("alice@example.test");
    const comms = fakeService(accepted);
    const pages = goodSite();
    const watch = new WatchService(store, plans, { fetcher: fakeWeb(pages), certDays: async () => 90,
      notifier: communicationsNotifier(store, { url: "https://comms.test/", key: KEY }, "analyzer.website_watch_alert", comms.send) });
    await watch.configure(acct, site, true, "weekly");
    await watch.check(site.id);
    pages[`${B}/`] = { status: 0 };
    await watch.check(site.id);
    expect(comms.calls).toHaveLength(1);
    const c = comms.calls[0];
    expect(c.url).toBe("https://comms.test/v1/communications/messages");
    expect(c.key).toBe(KEY);
    expect(c.body).toMatchObject({
      message_type: "transactional", channel: "email", template_key: "analyzer.website_watch_alert",
      recipient_reference: "alice@example.test", business_reference: `website_watch:${site.id}`,
      variables: { website: `${B}/`, severity: "critical" },
    });
    expect(c.body.idempotency_key).toMatch(/^analyzer-watch-\d+$/);
  });

  it("sends nothing for portal organisations, people without an email, or when not configured", async () => {
    const comms = fakeService(accepted);
    const org = await setup();
    const n1 = communicationsNotifier(org.store, { url: "https://comms.test", key: KEY }, undefined, comms.send);
    await n1(org.site, { kind: "down", severity: "critical", message: "x", url: null, details: {} });
    const noEmail = await standalone(null);
    await communicationsNotifier(noEmail.store, { url: "https://comms.test", key: KEY }, undefined, comms.send)(noEmail.site, { kind: "down", severity: "critical", message: "x", url: null, details: {} });
    const withEmail = await standalone("a@example.test");
    await communicationsNotifier(withEmail.store, null, undefined, comms.send)(withEmail.site, { kind: "down", severity: "critical", message: "x", url: null, details: {} });
    expect(comms.calls).toHaveLength(0);
  });

  it("one notifier failing does not stop the next", async () => {
    const seen: string[] = [];
    const n = allNotifiers(async () => { throw new Error("portal down"); }, async (_s, e) => void seen.push(e.kind));
    const { site } = await standalone(null);
    await n(site, { kind: "down", severity: "critical", message: "x", url: null, details: {} });
    expect(seen).toEqual(["down"]);
  });
});

describe("Monitoring", () => {
  it("reports observations with the Analyzer's key, and never throws", async () => {
    const mon = fakeService(() => new Response("{}", { status: 202 }));
    const r = new MonitoringReporter({ url: "https://mon.test", key: KEY }, "analyzer", mon.send);
    expect(await r.report("worker_heartbeat", "healthy", 3)).toBe(true);
    expect(mon.calls[0].url).toBe("https://mon.test/v1/monitoring/ingest");
    expect(mon.calls[0].body).toMatchObject({ component_key: "analyzer", check_key: "worker_heartbeat", status: "healthy", metric_value: 3 });
    expect(mon.calls[0].body.event_id).toMatch(/^analyzer-/);
    expect(new Date(mon.calls[0].body.observed_at).getTime()).not.toBeNaN();

    const notRegistered = new MonitoringReporter({ url: "https://mon.test", key: KEY }, "analyzer", fakeService(() => new Response("{}", { status: 404 })).send);
    expect(await notRegistered.report("scan_engine", "unhealthy")).toBe(false);
    const down = new MonitoringReporter({ url: "https://mon.test", key: KEY }, "analyzer", (async () => { throw new TypeError("fetch failed"); }) as typeof fetch);
    expect(await down.report("scan_engine", "unhealthy")).toBe(false);
    expect(await new MonitoringReporter(null).report("x", "healthy")).toBe(false);
  });
});
