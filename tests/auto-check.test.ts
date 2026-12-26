import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { findings } from "@/lib/db/schema";
import { AutoCheckFollowUp } from "@/lib/service/auto-check";
import { CrmTaskClient, findingUuid } from "@/lib/service/crm-tasks";
import type { ScanTrigger } from "@/lib/service/store";
import { services } from "./helpers";

/**
 * After AWEN publishes a website and the Analyzer checks it (DECISION-008 §2.16–2.19):
 * the report goes to the client's portal, and "Fix now" problems to the staff CRM.
 */
const ORG = "11111111-2222-4333-8444-555555555555";
const TASK_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

type Call = { url: string; headers: Record<string, string>; body: Record<string, unknown> };
function recorder(status = 200, reply: unknown = {}) {
  const calls: Call[] = [];
  const send = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify(reply), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { calls, send };
}

async function checked(trigger: ScanTrigger = "auto_first", ref = `org:${ORG}`) {
  const s = await services();
  const account = await s.store.account(ref);
  const r = await s.scans.request(account, "https://example.co.za", trigger);
  if (!r.ok) throw new Error("request failed");
  const scan = await s.scans.run(r.scan.id);
  return { s, account, scan, site: r.site };
}

/** Make one open finding a "Fix now" (critical) problem. */
async function makeCritical(s: Awaited<ReturnType<typeof services>>, siteId: number) {
  const [f] = await s.db.select().from(findings).where(eq(findings.siteId, siteId)).limit(1);
  await s.db.update(findings).set({ severity: "critical", status: "open" }).where(eq(findings.id, f.id));
  return f.id;
}

describe("after an automatic check: the report goes to the client's portal", () => {
  it("sends analyzer.report_ready with the grade and the free view only, with a fixed event id", async () => {
    const { s, scan, site } = await checked();
    const portal = recorder();
    const f = new AutoCheckFollowUp({ store: s.store, portal: { url: "https://portal.test/hook", token: "tok" }, crm: null, send: portal.send });

    expect(await f.handle(scan)).toEqual({ portal: "sent", crmTasks: 0 });
    expect(portal.calls).toHaveLength(1);
    const c = portal.calls[0];
    expect(c.url).toBe("https://portal.test/hook");
    expect(c.headers.Authorization).toBe("Bearer tok");
    expect(c.body).toMatchObject({
      event: "analyzer.report_ready", event_id: `analyzer-report-${scan!.id}`, org: ORG, site_id: site.id,
      scan_id: scan!.id, trigger: "auto_first", grade: scan!.grade, points: scan!.points, max_points: 1000,
    });
    const top = c.body.top_problems as Record<string, unknown>[];
    expect(top.length).toBeLessThanOrEqual(3);
    for (const p of top) expect(Object.keys(p).sort()).toEqual(["hint", "label", "priority"]); // never the exact pages

    // A retry of the same job sends the same event id, so the portal can drop the repeat.
    await f.handle(scan);
    expect(portal.calls[1].body.event_id).toBe(c.body.event_id);
  });

  it("only for publish checks of portal organisations that finished with a report", async () => {
    const portal = recorder();
    const cfg = { portal: { url: "https://portal.test/hook", token: "tok" }, crm: null, send: portal.send };

    const manual = await checked("manual");
    expect((await new AutoCheckFollowUp({ store: manual.s.store, ...cfg }).handle(manual.scan)).portal).toBe("skipped");
    const person = await checked("auto_first", "standalone:someone");
    expect((await new AutoCheckFollowUp({ store: person.s.store, ...cfg }).handle(person.scan)).portal).toBe("skipped");
    const failed = await checked();
    expect((await new AutoCheckFollowUp({ store: failed.s.store, ...cfg }).handle({ ...failed.scan!, status: "failed", report: null })).portal).toBe("skipped");
    const unset = await checked();
    expect((await new AutoCheckFollowUp({ store: unset.s.store, ...cfg, portal: { url: "", token: "" } }).handle(unset.scan)).portal).toBe("skipped");
    expect(portal.calls).toHaveLength(0);
  });

  it("a portal that is down is logged, not thrown (the report is still in the portal)", async () => {
    const { s, scan } = await checked("auto_publish");
    const down = recorder(503);
    expect((await new AutoCheckFollowUp({ store: s.store, portal: { url: "https://portal.test/hook", token: "tok" }, crm: null, send: down.send }).handle(scan)).portal).toBe("failed");
    const unreachable = (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch;
    expect((await new AutoCheckFollowUp({ store: s.store, portal: { url: "https://portal.test/hook", token: "tok" }, crm: null, send: unreachable }).handle(scan)).portal).toBe("failed");
  });
});

describe("after an automatic check: \"Fix now\" problems become staff CRM tasks", () => {
  const noPortal = { url: "", token: "" };

  it("makes one task per open Fix-now problem, with the Analyzer's service key, and never twice", async () => {
    const { s, scan, site } = await checked();
    await s.db.update(findings).set({ severity: "high" }).where(eq(findings.siteId, site.id)); // start with no Fix-now problems
    const findingId = await makeCritical(s, site.id);
    const crmCalls = recorder(201, { task: { id: TASK_ID }, analyzer_finding_id: "x" });
    const crm = { client: new CrmTaskClient("https://crm.test", crmCalls.send), serviceKey: "hnsp_analyzer_key" };
    const f = new AutoCheckFollowUp({ store: s.store, portal: noPortal, crm });

    expect(await f.handle(scan)).toEqual({ portal: "skipped", crmTasks: 1 });
    expect(crmCalls.calls).toHaveLength(1);
    // CRM's Analyzer intake route (Crm-Api app/crm_inbound_api.py), as the Analyzer itself.
    expect(crmCalls.calls[0].url).toBe("https://crm.test/v1/crm/api/tasks/from-finding");
    expect(crmCalls.calls[0].headers["X-Service-Principal-Key"]).toBe("hnsp_analyzer_key");
    expect(crmCalls.calls[0].headers["X-Organisation-ID"]).toBe(ORG);
    expect(crmCalls.calls[0].headers.Authorization).toBeUndefined();
    // CRM refuses unknown fields, so the body has exactly its fields.
    const body = crmCalls.calls[0].body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["analyzer_finding_id", "analyzer_finding_type", "description", "priority", "severity", "title"]);
    expect(body).toMatchObject({ priority: "urgent", severity: "critical" });
    const [critical] = await s.db.select().from(findings).where(eq(findings.id, findingId));
    expect(body.analyzer_finding_id).toBe(findingUuid(findingId));
    expect(body.analyzer_finding_type).toBe(critical.checkId);
    const [row] = await s.db.select().from(findings).where(eq(findings.id, findingId));
    expect(row.crmTaskId).toBe(TASK_ID);

    // The next publish check finds the same problem: no second task.
    expect((await f.handle(scan)).crmTasks).toBe(0);
    expect(crmCalls.calls).toHaveLength(1);
  });

  it("only Fix-now problems; nothing when switched off; a refused task is tried again next time", async () => {
    const { s, scan, site } = await checked();
    await s.db.update(findings).set({ severity: "high" }).where(eq(findings.siteId, site.id));
    await makeCritical(s, site.id); // exactly one Fix-now problem; the rest are "Important"

    // Switched off: no calls at all.
    const off = recorder(201, { id: TASK_ID });
    expect((await new AutoCheckFollowUp({ store: s.store, portal: noPortal, crm: null, send: off.send }).handle(scan)).crmTasks).toBe(0);
    expect(off.calls).toHaveLength(0);

    // CRM refuses (e.g. the Analyzer's key lacks crm.task.from_finding): released, so it is tried again next time.
    const refused = recorder(403, { detail: "Not authenticated" });
    const f = new AutoCheckFollowUp({ store: s.store, portal: noPortal, crm: { client: new CrmTaskClient("https://crm.test", refused.send), serviceKey: "k" } });
    expect((await f.handle(scan)).crmTasks).toBe(0);
    expect((await f.handle(scan)).crmTasks).toBe(0);
    expect(refused.calls).toHaveLength(2); // one Fix-now problem, tried once per run; "Important" ones never sent
  });

  it("organisations without a Core organisation id get no CRM tasks", async () => {
    const { s, scan, site } = await checked("auto_first", "org:legacy-portal-42");
    await makeCritical(s, site.id);
    const crmCalls = recorder(201, { id: TASK_ID });
    const f = new AutoCheckFollowUp({ store: s.store, portal: noPortal, crm: { client: new CrmTaskClient("https://crm.test", crmCalls.send), serviceKey: "k" } });
    expect((await f.handle(scan)).crmTasks).toBe(0);
    expect(crmCalls.calls).toHaveLength(0);
  });
});

describe("finding ids as UUIDs for CRM", () => {
  it("are valid version 5 UUIDs, the same every time for a finding, and different between findings", () => {
    const a = findingUuid(42);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(findingUuid(42)).toBe(a);
    expect(findingUuid(43)).not.toBe(a);
  });
});
