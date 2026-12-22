import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { StaffApi } from "@/lib/api/staff-api";
import { auditLog } from "@/lib/db/schema";
import { goodSite, services, tokenKit } from "./helpers";

const F = "analyzer:read:findings";

let api: StaffApi;
let s: Awaited<ReturnType<typeof services>>;
let sign: Awaited<ReturnType<typeof tokenKit>>["sign"];
const staff = () => sign({ service: "analyzer-dashboard", scope: F });
const q = (o: Record<string, string> = {}) => new URLSearchParams(o);

type ListBody = { findings: { id: number; severity: string; status: string; site: { host: string }; account: { ref: string } }[]; total: number; totals: { status: Record<string, number> } };

/** Two client accounts, each with one checked website. */
async function twoClients() {
  const pages = { ...goodSite() };
  for (const [k, v] of Object.entries(goodSite())) pages[k.replace("example.co.za", "other.co.za")] = { ...v, finalUrl: v.finalUrl?.replace("example.co.za", "other.co.za") };
  s = await services(pages);
  const kit = await tokenKit();
  sign = kit.sign;
  api = new StaffApi({ tokens: kit.verifier, store: s.store });
  for (const [ref, url] of [["org:acme", "example.co.za"], ["org:beta", "other.co.za"]]) {
    const acct = await s.store.account(ref, { kind: "business" });
    const r = await s.scans.request(acct, url, "manual");
    if (!r.ok) throw new Error(r.error);
    await s.scans.run(r.scan.id);
  }
}

beforeEach(twoClients);

describe("staff API: who may call", () => {
  it("refuses no token, a client service, a missing scope and an org-bound token", async () => {
    expect((await api.handle("GET", "staff/findings", null, q())).status).toBe(401);
    expect((await api.handle("GET", "staff/findings", await sign({ service: "client-portal", scope: F }), q())).status).toBe(401);
    expect((await api.handle("GET", "staff/findings", await sign({ service: "analyzer-dashboard", scope: "analyzer:read:report" }), q())).status).toBe(401);
    expect((await api.handle("GET", "staff/findings", await sign({ service: "staff-crm", scope: F, org: "acme" }), q())).status).toBe(403);
    expect((await api.handle("GET", "staff/findings", await sign({ service: "staff-crm", scope: F }), q())).status).toBe(200);
  });

  it("is read-only", async () => {
    expect((await api.handle("POST", "staff/findings", await staff(), q())).status).toBe(405);
  });
});

describe("staff API: findings list", () => {
  it("shows findings from every client, worst first", async () => {
    const r = await api.handle("GET", "staff/findings", await staff(), q({ limit: "200" }));
    expect(r.status).toBe(200);
    const b = r.body as ListBody;
    expect(new Set(b.findings.map((f) => f.account.ref))).toEqual(new Set(["org:acme", "org:beta"]));
    expect(b.total).toBe(b.findings.length);
    const order = ["critical", "high", "medium", "low"];
    const ranks = b.findings.map((f) => order.indexOf(f.severity));
    expect(ranks).toEqual([...ranks].sort((a, c) => a - c));
    expect(b.totals.status.open).toBe(b.total);
  });

  it("filters by search, severity and status, and pages", async () => {
    const all = (await api.handle("GET", "staff/findings", await staff(), q({ limit: "200" }))).body as ListBody;
    const other = (await api.handle("GET", "staff/findings", await staff(), q({ search: "other.co", limit: "200" }))).body as ListBody;
    expect(other.total).toBeGreaterThan(0);
    expect(other.findings.every((f) => f.site.host === "other.co.za")).toBe(true);
    // LIKE wildcards are matched literally
    expect(((await api.handle("GET", "staff/findings", await staff(), q({ search: "%" }))).body as ListBody).total).toBe(0);
    const sev = all.findings[0].severity;
    const bySev = (await api.handle("GET", "staff/findings", await staff(), q({ severity: sev, limit: "200" }))).body as ListBody;
    expect(bySev.findings.every((f) => f.severity === sev)).toBe(true);
    expect(((await api.handle("GET", "staff/findings", await staff(), q({ status: "resolved" }))).body as ListBody).total).toBe(0);
    expect(((await api.handle("GET", "staff/findings", await staff(), q({ status: "unresolved" }))).body as ListBody).total).toBe(all.total);
    const page2 = (await api.handle("GET", "staff/findings", await staff(), q({ limit: "2", offset: "2" }))).body as ListBody;
    expect(page2.findings.map((f) => f.id)).toEqual(all.findings.slice(2, 4).map((f) => f.id));
  });

  it("rejects bad filters", async () => {
    const bads: Record<string, string>[] = [{ severity: "urgent" }, { date_from: "22/12/2026" }, { limit: "5000" }, { area: "x;drop" }];
    for (const bad of bads) {
      expect((await api.handle("GET", "staff/findings", await staff(), q(bad))).status).toBe(422);
    }
  });
});

describe("staff API: one finding", () => {
  it("shows evidence and history, and the view is audited", async () => {
    const list = (await api.handle("GET", "staff/findings", await staff(), q())).body as ListBody;
    const id = list.findings[0].id;
    const r = await api.handle("GET", `staff/findings/${id}`, await staff(), q());
    expect(r.status).toBe(200);
    const b = r.body as { finding: { id: number }; evidence: { scan_id: number; hint: string; rules_version: string }; history: { kind: string }[] };
    expect(b.finding.id).toBe(id);
    expect(b.evidence.hint.length).toBeGreaterThan(0);
    expect(b.evidence.rules_version).toBeTruthy();
    expect(b.history.map((h) => h.kind)).toEqual(["opened"]);
    const audit = await s.db.select().from(auditLog).where(eq(auditLog.action, "staff.view_finding"));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor: "service:analyzer-dashboard", target: `finding:${id}` });
    expect((await api.handle("GET", "staff/findings/999999", await staff(), q())).status).toBe(404);
  });
});
