import { beforeEach, describe, expect, it } from "vitest";
import { PortalApi } from "@/lib/api/portal-api";
import { goodSite, services, tokenKit } from "./helpers";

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
  api = new PortalApi({ tokens: kit.verifier, store: s.store, scoped: s.scoped });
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
  it("AWEN publishes a client website: checked every publish, free, and the report shows straight away", async () => {
    const t = await tok("awen", W);
    const read = await tok("client-portal", R);
    const first = await api.handle("POST", "/events/site-published", t, { org: "acme", url: "https://example.co.za", site_ref: "awen-site-9" });
    expect(first.status).toBe(202);
    expect(first.body).toMatchObject({ status: "scan_started" });
    const firstId = (first.body as { scan_id: number }).scan_id;
    // No "Get a report" step: the widget is on and says the website is being checked.
    expect((await api.handle("GET", "/orgs/acme/widget", read, null)).body).toMatchObject({ state: "no_report", checking: true, site_url: "https://example.co.za/" });
    // Publishing again while that check runs joins it instead of starting another.
    const joined = await api.handle("POST", "/events/site-published", t, { org: "acme", url: "example.co.za" });
    expect(joined.body).toMatchObject({ status: "check_in_progress", scan_id: firstId });
    await s.scans.run(firstId);
    expect((await api.handle("GET", "/orgs/acme/widget", read, null)).body).toMatchObject({ state: "ready", checking: false });

    // A later publish (minutes or seconds later) is checked again, as "auto_publish".
    const again = await api.handle("POST", "/events/site-published", t, { org: "acme", url: "example.co.za" });
    expect(again.body).toMatchObject({ status: "scan_started" });
    const againId = (again.body as { scan_id: number }).scan_id;
    expect(againId).not.toBe(firstId);
    expect((await s.store.scanById(againId))?.trigger).toBe("auto_publish");
    expect((await api.handle("GET", "/orgs/acme/widget", read, null)).body).toMatchObject({ state: "ready", checking: true });
    await s.scans.run(againId);

    const acct = await s.store.account("org:acme");
    expect((await s.plans.allowance(acct)).used).toBe(0); // checks of HiveNest-built websites are free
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
    api = new PortalApi({ tokens: kit.verifier, store: s.store, scoped: s.scoped });
    const w = await kit.sign({ service: "client-portal", scope: W });
    await api.handle("POST", "/orgs/acme/scans", w, { url: "example.co.za" });
    const r = await api.handle("POST", "/orgs/acme/scans", w, { url: "another.co.za" });
    expect(r.status).toBe(402);
    expect(r.body).toMatchObject({ error: "limit_reached", allowance: { limit: 1, left: 0 } });
  });

  it("v2 callers get the finished report in the same response", async () => {
    const kit = await tokenKit();
    api = new PortalApi({
      tokens: kit.verifier, store: s.store, scoped: s.scoped,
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

// ------------------------------------------------------------- CRM tasks
import { CrmTaskClient } from "@/lib/service/crm-tasks";

describe("portal API: a problem becomes a CRM task", () => {
  const ORG = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const SESSION = "b".repeat(43);
  const TASK = "12345678-1234-4234-8234-123456789abc";

  /** Stands in for Crm-Api POST /v1/crm/organisations/{org}/tasks. */
  function fakeCrm(answer: () => Response | Promise<Response>) {
    const calls: { url: string; auth: string | null; body: any }[] = [];
    const send = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), auth: new Headers(init.headers).get("Authorization"), body: JSON.parse(String(init.body)) });
      return answer();
    }) as typeof fetch;
    return { send, calls };
  }

  async function withFinding(crm: ReturnType<typeof fakeCrm>) {
    const s = await services(goodSite());
    const kit = await tokenKit();
    const api = new PortalApi({ tokens: kit.verifier, store: s.store, scoped: s.scoped, crm: new CrmTaskClient("https://crm.test", crm.send) });
    const auth = await kit.sign({ service: "client-portal", scope: `${R} ${W}` });
    const start = await api.handle("POST", `/orgs/${ORG}/scans`, auth, { url: "https://example.co.za" });
    expect(start.status).toBe(202);
    await s.scans.run(s.queue.ids[0]);
    const site = (await s.store.findingsForSite((start.body as { site_id: number }).site_id))[0];
    expect(site).toBeDefined();
    const path = `/orgs/${ORG}/sites/${site.siteId}/findings/${site.checkId}/crm-task`;
    return { ...s, api, auth, path, finding: site };
  }

  it("creates the task in CRM as the signed-in person, links it, and never makes a second one", async () => {
    const crm = fakeCrm(() => new Response(JSON.stringify({ id: TASK, title: "x" }), { status: 201 }));
    const { api, auth, path, store, finding } = await withFinding(crm);
    const r = await api.handle("POST", path, auth, null, false, SESSION);
    expect(r).toEqual({ status: 201, body: { crm_task_id: TASK, created: true } });
    expect(crm.calls[0].url).toBe(`https://crm.test/v1/crm/organisations/${ORG}/tasks`);
    expect(crm.calls[0].auth).toBe(`Bearer ${SESSION}`);
    expect(crm.calls[0].body).toMatchObject({ source_type: "analyzer_finding", title: `Website: ${finding.label}` });
    expect(["low", "normal", "high", "urgent"]).toContain(crm.calls[0].body.priority);
    expect((await api.handle("POST", path, auth, null, false, SESSION)).body).toEqual({ crm_task_id: TASK, created: false });
    expect(crm.calls).toHaveLength(1);
    expect((await store.findingsForSite(finding.siteId)).find((f) => f.id === finding.id)).toMatchObject({ crmTaskId: TASK, crmTaskState: "linked" });
  });

  it("two requests at once make one task", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const crm = fakeCrm(async () => (await gate, new Response(JSON.stringify({ id: TASK }), { status: 201 })));
    const { api, auth, path } = await withFinding(crm);
    const first = api.handle("POST", path, auth, null, false, SESSION);
    await new Promise((r) => setTimeout(r, 50));
    const second = await api.handle("POST", path, auth, null, false, SESSION);
    expect(second.status).toBe(409);
    release();
    expect((await first).status).toBe(201);
    expect(crm.calls).toHaveLength(1);
  });

  it("CRM saying no releases the claim with a plain reason; an unknown outcome keeps it", async () => {
    const answers = [new Response(JSON.stringify({ detail: "Action 'crm.task.create' requires approval." }), { status: 403 })];
    const crm = fakeCrm(() => answers.shift() ?? new Response(JSON.stringify({ id: TASK }), { status: 201 }));
    const { api, auth, path } = await withFinding(crm);
    const no = await api.handle("POST", path, auth, null, false, SESSION);
    expect(no).toMatchObject({ status: 403, body: { message: expect.stringMatching(/approval/) } });
    expect((await api.handle("POST", path, auth, null, false, SESSION)).status).toBe(201); // claim was released

    const down = fakeCrm(() => { throw new TypeError("fetch failed"); });
    const d = await withFinding(down);
    expect((await d.api.handle("POST", d.path, d.auth, null, false, SESSION)).status).toBe(502);
    expect((await d.api.handle("POST", d.path, d.auth, null, false, SESSION)).status).toBe(409); // kept: CRM may have made it
  });

  it("needs the person's session, a Core organisation id and the scan scope", async () => {
    const crm = fakeCrm(() => new Response(JSON.stringify({ id: TASK }), { status: 201 }));
    const { api, auth, path } = await withFinding(crm);
    expect((await api.handle("POST", path, auth, null, false, null)).status).toBe(401);
    const kit = await tokenKit();
    const readOnly = new PortalApi({ tokens: kit.verifier, store: (await services()).store, scoped: (await services()).scoped, crm: new CrmTaskClient("https://crm.test", crm.send) });
    expect((await readOnly.handle("POST", path, await kit.sign({ service: "client-portal", scope: R }), null, false, SESSION)).status).toBe(401);
    expect((await api.handle("POST", path.replace(ORG, "acme"), auth, null, false, SESSION)).status).toBe(422);
    expect(crm.calls).toHaveLength(0);
  });
  it("the site report says CRM is connected and which problems are already on the task list", async () => {
    const crm = fakeCrm(() => new Response(JSON.stringify({ id: TASK }), { status: 201 }));
    const { api, auth, path, finding } = await withFinding(crm);
    const report = async () => (await api.handle("GET", `/orgs/${ORG}/sites/${finding.siteId}/report`, auth, null)).body as { crm: { enabled: boolean; tasks: Record<string, string> } };
    expect((await report()).crm).toEqual({ enabled: true, tasks: {} });
    await api.handle("POST", path, auth, null, false, SESSION);
    expect((await report()).crm.tasks).toEqual({ [finding.checkId]: TASK });
  });
});
