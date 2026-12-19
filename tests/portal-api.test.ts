import { beforeEach, describe, expect, it } from "vitest";
import { PortalApi } from "@/lib/api/portal-api";
import { WatchService } from "@/lib/service/watch-service";
import { fakeWeb, goodSite, services, tokenKit } from "./helpers";

const R = "analyzer:read:report";
const W = "analyzer:write:scan";
const P = "analyzer:write:plan";

let api: PortalApi;
let s: Awaited<ReturnType<typeof services>>;
let sign: Awaited<ReturnType<typeof tokenKit>>["sign"];
const tok = (service: string, scope: string, extra: Record<string, unknown> = {}) => sign({ service, scope, ...extra });

beforeEach(async () => {
  s = await services();
  const kit = await tokenKit();
  sign = kit.sign;
  const watch = new WatchService(s.store, s.plans, { fetcher: fakeWeb(goodSite()), certDays: async () => 90 });
  api = new PortalApi({ tokens: kit.verifier, store: s.store, plans: s.plans, scans: s.scans, watch });
});

describe("portal API: who may call", () => {
  it("no token, a forged token or an expired token gets the same 401", async () => {
    const other = await tokenKit();
    for (const auth of [null, "Bearer abc", await other.sign({ service: "client-portal", scope: R }), await sign({ service: "client-portal", scope: R }, { exp: "-10m" })]) {
      const r = await api.handle("GET", "/orgs/acme/widget", auth, null);
      expect(r.status).toBe(401);
      expect(r.body).toEqual({ error: "Unauthorized", message: "A valid HiveNest service token is required." });
    }
  });

  it("wrong scope, unknown service or wrong issuer is refused", async () => {
    expect((await api.handle("POST", "/orgs/acme/scans", await tok("client-portal", R), { url: "example.co.za" })).status).toBe(401);
    expect((await api.handle("GET", "/orgs/acme/widget", await tok("storefront", R), null)).status).toBe(401);
    expect((await api.handle("GET", "/orgs/acme/widget", await sign({ service: "client-portal", scope: R }, { iss: "https://evil.test" }), null)).status).toBe(401);
  });

  it("only the client portal may set the plan", async () => {
    expect((await api.handle("PUT", "/orgs/acme/plan", await tok("awen", P), { package: "business" })).status).toBe(401);
    const r = await api.handle("PUT", "/orgs/acme/plan", await tok("client-portal", P), { package: "business", expires_at: "2027-12-31T00:00:00Z" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ plan: "paid", package: "business" });
  });
});

describe("portal API: tenant isolation", () => {
  it("an org-bound token cannot reach another org", async () => {
    const r = await api.handle("GET", "/orgs/other/widget", await tok("client-portal", R, { org: "acme" }), null);
    expect(r.status).toBe(403);
  });

  it("one org cannot read, watch or see alerts for another org's site or scan", async () => {
    const start = await api.handle("POST", "/orgs/acme/scans", await tok("client-portal", W), { url: "example.co.za" });
    const { site_id, scan_id } = start.body as { site_id: number; scan_id: number };
    await s.scans.run(scan_id);
    const read = await tok("client-portal", R);
    const write = await tok("client-portal", W);
    expect((await api.handle("GET", `/orgs/acme/sites/${site_id}/report`, read, null)).status).toBe(200);
    expect((await api.handle("GET", `/orgs/intruder/sites/${site_id}/report`, read, null)).status).toBe(404);
    expect((await api.handle("GET", `/orgs/intruder/scans/${scan_id}`, read, null)).status).toBe(404);
    expect((await api.handle("GET", `/orgs/intruder/sites/${site_id}/alerts`, read, null)).status).toBe(404);
    expect((await api.handle("PUT", `/orgs/intruder/sites/${site_id}/watch`, write, { on: true })).status).toBe(404);
  });
});

describe("portal API: the client journey", () => {
  it("AWEN publishes a client website: first check is queued once, free, then already_checked", async () => {
    const t = await tok("awen", W);
    const first = await api.handle("POST", "/events/site-published", t, { org: "acme", url: "https://example.co.za", site_ref: "awen-site-9" });
    expect(first.status).toBe(202);
    expect(first.body).toMatchObject({ status: "scan_started" });
    await s.scans.run((first.body as { scan_id: number }).scan_id);
    const again = await api.handle("POST", "/events/site-published", t, { org: "acme", url: "example.co.za" });
    expect(again.body).toMatchObject({ status: "already_checked" });
    const w = await api.handle("GET", "/orgs/acme/widget", await tok("client-portal", R), null);
    expect(w.body).toMatchObject({ state: "not_activated", site_url: "https://example.co.za/" });
    const acct = await s.store.account("org:acme");
    expect((await s.plans.allowance(acct)).used).toBe(0); // the first check was a gift
  });

  it("rejects a bad site-published body", async () => {
    const r = await api.handle("POST", "/events/site-published", await tok("awen", W), { org: "bad org!", url: "" });
    expect(r.status).toBe(422);
  });

  it("widget -> activate -> check -> report -> recommend watch", async () => {
    const read = await tok("client-portal", R);
    const write = await tok("client-portal", W);
    expect((await api.handle("GET", "/orgs/acme/widget", read, null)).body).toMatchObject({ state: "not_activated", button: "Get my report" });
    expect((await api.handle("POST", "/orgs/acme/activate", write, {})).body).toMatchObject({ state: "no_report" });

    const start = await api.handle("POST", "/orgs/acme/scans", write, { url: "example.co.za" });
    expect(start.status).toBe(202);
    const { scan_id, site_id } = start.body as { scan_id: number; site_id: number };
    expect((await api.handle("GET", `/orgs/acme/scans/${scan_id}`, read, null)).body).toMatchObject({ scan_status: "queued" });
    await s.scans.run(scan_id);

    const rep = await api.handle("GET", `/orgs/acme/scans/${scan_id}`, read, null);
    expect(rep.body).toMatchObject({ plan: "free", scan_status: "partial", watch: { on: false, recommended: true } });
    expect((await api.handle("GET", "/orgs/acme/widget", read, null)).body).toMatchObject({ state: "ready", button: "See full report", site_id });

    const sites = await api.handle("GET", "/orgs/acme/sites", read, null);
    expect((sites.body as any).sites[0]).toMatchObject({ id: site_id, url: "https://example.co.za/" });

    expect((await api.handle("PUT", `/orgs/acme/sites/${site_id}/watch`, write, { on: true, frequency: "daily" })).status).toBe(402);
    const on = await api.handle("PUT", `/orgs/acme/sites/${site_id}/watch`, write, { on: true, frequency: "weekly" });
    expect(on.body).toMatchObject({ watch: { on: true, frequency: "weekly" } });
  });

  it("the free limit returns 402 with the allowance", async () => {
    const pages = goodSite();
    s = await services(pages, { freeScanLimit: 1 });
    const kit = await tokenKit();
    api = new PortalApi({ tokens: kit.verifier, store: s.store, plans: s.plans, scans: s.scans, watch: new WatchService(s.store, s.plans) });
    const w = await kit.sign({ service: "client-portal", scope: W });
    await api.handle("POST", "/orgs/acme/scans", w, { url: "example.co.za" });
    const r = await api.handle("POST", "/orgs/acme/scans", w, { url: "another.co.za" });
    expect(r.status).toBe(402);
    expect(r.body).toMatchObject({ error: "limit_reached", allowance: { limit: 1, left: 0 } });
  });

  it("v2 callers get the finished report in the same response", async () => {
    const kit = await tokenKit();
    api = new PortalApi({
      tokens: kit.verifier, store: s.store, plans: s.plans, scans: s.scans, watch: new WatchService(s.store, s.plans),
      waitForScan: async (id) => s.scans.run(id),
    });
    const r = await api.handle("POST", "/orgs/acme/scans", await kit.sign({ service: "client-portal", scope: W }), { url: "example.co.za" }, true);
    expect(r.status).toBe(200);
    expect(r.body).toHaveProperty("grade");
  });

  it("records an audit entry for consequential actions", async () => {
    await api.handle("PUT", "/orgs/acme/plan", await tok("client-portal", P), { package: "business" });
    const rows = await s.db.query.auditLog.findMany();
    expect(rows.map((r) => r.action)).toContain("plan.portal_package");
  });
});
