import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { StaffApi } from "@/lib/api/staff-api";
import { auditLog } from "@/lib/db/schema";
import { goodSite, services, tokenKit } from "./helpers";

const F = "analyzer:read:findings";

let api: StaffApi;
let s: Awaited<ReturnType<typeof services>>;
let sign: Awaited<ReturnType<typeof tokenKit>>["sign"];
/** Staff CRM signs its own staff in, so it may call as a service (the dashboard needs a person: see below). */
const staff = () => sign({ service: "staff-crm", scope: F });
const nobodyIsStaff = { check: async () => ({ ok: false as const, reason: "not_configured" as const }) };
const q = (o: Record<string, string> = {}) => new URLSearchParams(o);

type ListBody = { findings: { id: number; severity: string; status: string; site: { host: string }; account: { ref: string } }[]; total: number; totals: { status: Record<string, number> } };

/** Two client accounts, each with one checked website. */
async function twoClients() {
  const pages = { ...goodSite() };
  for (const [k, v] of Object.entries(goodSite())) pages[k.replace("example.co.za", "other.co.za")] = { ...v, finalUrl: v.finalUrl?.replace("example.co.za", "other.co.za") };
  s = await services(pages);
  const kit = await tokenKit();
  sign = kit.sign;
  api = new StaffApi({ tokens: kit.verifier, store: s.store, staff: nobodyIsStaff });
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
    expect(audit[0]).toMatchObject({ actor: "service:staff-crm", target: `finding:${id}` });
    expect((await api.handle("GET", "staff/findings/999999", await staff(), q())).status).toBe(404);
  });
});

// ------------------------------------------------------- staff people through Core
import { CoreStaffClient } from "@/lib/auth/core-staff";

describe("staff API: people signed in through Core", () => {
  const ORG = "99999999-8888-4777-8666-555555555555";
  const ALICE = "11111111-2222-4333-8444-555555555555";
  type Person = { status?: string; totp?: boolean; member?: "active" | "suspended" | null; perms?: string[] };

  /** Stands in for Core: /v1/auth/me, /v1/auth/mfa/status, /v1/organisations/{org}/context. */
  function fakeCore(people: Record<string, Person>, opts: { down?: boolean } = {}) {
    const calls: string[] = [];
    const send = (async (url: string, init: RequestInit) => {
      const path = new URL(String(url)).pathname;
      calls.push(path);
      if (opts.down) throw new TypeError("fetch failed");
      const token = /^Bearer (.+)$/.exec(new Headers(init.headers).get("Authorization") ?? "")?.[1] ?? "";
      const p = people[token];
      const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
      if (!p) return json(401, { detail: "Not authenticated." });
      if (path === "/v1/auth/me") return json(200, { id: ALICE, email: "alice@hivenest.test", first_name: "Alice", status: p.status ?? "active" });
      if (path === "/v1/auth/mfa/status") return json(200, { totp_enabled: p.totp ?? true, pending_enrollment: false, unused_recovery_codes: 8, trusted_device_count: 0 });
      if (path === `/v1/organisations/${ORG}/context`) {
        if (!p.member) return json(404, { detail: "Organisation not found." });
        return json(200, { organisation_id: ORG, name: "HiveNest", status: "active", membership_status: p.member, role_name: "Staff", permission_keys: p.perms ?? ["analyzer.findings.view"] });
      }
      return json(404, { detail: "Not found" });
    }) as typeof fetch;
    return { send, calls };
  }
  const S = (c: string) => c.repeat(43);
  const people: Record<string, Person> = {
    [S("a")]: { member: "active" },
    [S("b")]: { member: "active", totp: false },
    [S("c")]: { member: null },
    [S("d")]: { member: "active", perms: ["crm.tasks.view"] },
    [S("e")]: { member: "suspended" },
    [S("f")]: { member: "active", status: "disabled" },
  };
  const dashboard = () => sign({ service: "analyzer-dashboard", scope: F });
  const withCore = (core: ReturnType<typeof fakeCore>, org = ORG) => new StaffApi({ tokens: (api as unknown as { d: { tokens: never } }).d.tokens, store: s.store, staff: new CoreStaffClient("https://core.test", org, "analyzer.findings.view", core.send) });

  it("the dashboard needs a signed-in staff member; each refusal says why", async () => {
    const core = fakeCore(people);
    const a = withCore(core);
    const status = async (session: string | null) => {
      const r = await a.handle("GET", "staff/findings", await dashboard(), q(), session);
      return [r.status, (r.body as { error?: string }).error ?? "ok"];
    };
    expect(await status(null)).toEqual([401, "signed_out"]);
    expect(await status("x".repeat(43))).toEqual([401, "signed_out"]); // Core does not know it
    expect(await status(S("b"))).toEqual([403, "two_step_required"]);
    expect(await status(S("c"))).toEqual([403, "not_staff"]); // not in the HiveNest organisation
    expect(await status(S("d"))).toEqual([403, "not_staff"]); // member, but no Analyzer permission
    expect(await status(S("e"))).toEqual([403, "not_staff"]); // membership suspended
    expect(await status(S("f"))).toEqual([401, "signed_out"]); // account disabled
    expect(await status(S("a"))).toEqual([200, "ok"]);
  });

  it("records the person in the audit log, and caches Core's answer", async () => {
    const core = fakeCore(people);
    const a = withCore(core);
    const list = await a.handle("GET", "staff/findings", await dashboard(), q(), S("a"));
    const id = (list.body as ListBody).findings[0].id;
    const before = core.calls.length;
    expect((await a.handle("GET", `staff/findings/${id}`, await dashboard(), q(), S("a"))).status).toBe(200);
    expect(core.calls.length).toBe(before); // cached: no new Core calls
    const audit = await s.db.select().from(auditLog).where(eq(auditLog.action, "staff.view_finding"));
    expect(audit[0].actor).toBe(`staff:${ALICE} via service:analyzer-dashboard`);
  });

  it("nobody is staff until the HiveNest organisation is set, and Core down is 503, never a yes", async () => {
    const unset = withCore(fakeCore(people), "");
    expect((await unset.handle("GET", "staff/findings", await dashboard(), q(), S("a"))).status).toBe(503);
    const down = withCore(fakeCore(people, { down: true }));
    await expect(down.handle("GET", "staff/findings", await dashboard(), q(), S("a"))).rejects.toThrow(/Core did not answer/);
  });

  it("a person sent by Staff CRM is checked too", async () => {
    const a = withCore(fakeCore(people));
    expect((await a.handle("GET", "staff/findings", await staff(), q(), S("d"))).status).toBe(403);
    expect((await a.handle("GET", "staff/findings", await staff(), q(), S("a"))).status).toBe(200);
  });
});
