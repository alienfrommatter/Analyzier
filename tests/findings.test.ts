import { beforeEach, describe, expect, it } from "vitest";
import { makeCheck, type Problem } from "@/lib/grader/check";
import type { Report } from "@/lib/grader/types";
import { FindingsService } from "@/lib/service/findings";
import type { Account, Site } from "@/lib/service/store";
import { services } from "./helpers";

let s: Awaited<ReturnType<typeof services>>;
let account: Account;
let site: Site;

/** A check result: a problem level, "pass", or null for "not measured". */
type Result = Problem | "pass" | null;
const score = (r: Result) => (r === "pass" ? 1 : r === null ? null : 0);

function report(results: Record<string, Result>, opts: { pages?: number; reachable?: boolean } = {}): Report {
  const checks = Object.entries(results).map(([id, r]) => makeCheck(id, "seo", `Check ${id}`, 10, score(r), r === null || r === "pass" ? "high" : r, "hint", "detail", "fix", [{ url: "https://example.co.za/", note: "here" }]));
  return {
    rules_version: "2026.12.1",
    reachable: opts.reachable ?? true,
    pages_checked: Array.from({ length: opts.pages ?? 5 }, (_, i) => ({ url: `https://example.co.za/p${i}`, status: 200, load_ms: 100 })),
    checks,
    scanned_at: new Date().toISOString(),
  } as unknown as Report;
}

/** Saves a finished scan and records its findings, as the worker does. */
async function scanWith(results: Record<string, Result>, opts: { pages?: number; reachable?: boolean } = {}) {
  return s.store.forAccount(account.id, async (store) => {
    const r = report(results, opts);
    const scan = await store.saveScan({ siteId: site.id, accountId: account.id, trigger: "manual", counts: true, plan: "free", status: "done", report: r, rulesVersion: r.rules_version });
    const changes = await new FindingsService(store).record(scan, r);
    return { scan, changes };
  });
}

const findings = () => s.store.findingsForSite(site.id);
const one = async (checkId: string) => (await findings()).find((f) => f.checkId === checkId)!;

beforeEach(async () => {
  s = await services();
  account = await s.store.account("org:acme", { kind: "business" });
  site = await s.store.site(account.id, "https://example.co.za/");
});

describe("findings history", () => {
  it("opens one finding per failed check and ignores passes and unmeasured checks", async () => {
    const { changes } = await scanWith({ title: "high", alt: "medium", https: "pass", speed: null });
    expect(changes).toMatchObject({ opened: 2, resolved: 0 });
    const all = await findings();
    expect(all.map((f) => [f.checkId, f.status, f.severity]).sort()).toEqual([["alt", "open", "medium"], ["title", "open", "high"]]);
    expect((await s.store.findingEventsFor(all[0].id)).map((e) => e.kind)).toEqual(["opened"]);
  });

  it("seeing the same problem again updates it instead of duplicating it", async () => {
    await scanWith({ title: "high" });
    const { scan } = await scanWith({ title: "high" });
    const f = await one("title");
    expect((await findings()).length).toBe(1);
    expect(f).toMatchObject({ timesSeen: 2, lastSeenScanId: scan.id, status: "open" });
    expect((await s.store.findingEventsFor(f.id)).map((e) => e.kind)).toEqual(["opened"]);
  });

  it("records when a problem gets worse or better", async () => {
    await scanWith({ title: "medium" });
    await scanWith({ title: "critical" });
    await scanWith({ title: "low" });
    const f = await one("title");
    expect(f.severity).toBe("low");
    expect((await s.store.findingEventsFor(f.id)).map((e) => e.kind)).toEqual(["better", "worse", "opened"]);
  });

  it("a passed check resolves the finding, and the fixing scan is kept as proof", async () => {
    await scanWith({ title: "high" });
    const { scan, changes } = await scanWith({ title: "pass" });
    expect(changes.resolved).toBe(1);
    expect(await one("title")).toMatchObject({ status: "resolved", resolvedScanId: scan.id });
  });

  it("an inconclusive result is never treated as a fix", async () => {
    await scanWith({ title: "high", alt: "high" }, { pages: 25 });
    await scanWith({ title: null }, { pages: 25 }); // not measured
    await scanWith({ title: "pass", alt: "pass" }, { pages: 5 }); // smaller scan than the one that found it
    await scanWith({}, { reachable: false, pages: 0 }); // site down
    expect((await one("title")).status).toBe("open");
    expect((await one("alt")).status).toBe("open");
    await scanWith({ alt: "pass" }, { pages: 25 });
    expect((await one("alt")).status).toBe("resolved");
  });

  it("a problem that comes back after being fixed is reopened, not duplicated", async () => {
    await scanWith({ title: "high" });
    await scanWith({ title: "pass" });
    const { changes } = await scanWith({ title: "medium" });
    expect(changes.reopened).toBe(1);
    const f = await one("title");
    expect((await findings()).length).toBe(1);
    expect(f).toMatchObject({ status: "reopened", timesReopened: 1, resolvedScanId: null, resolvedAt: null, severity: "medium" });
    expect((await s.store.findingEventsFor(f.id)).map((e) => e.kind)).toEqual(["reopened", "resolved", "opened"]);
  });

  it("replaying an older or the same scan changes nothing (worker retries)", async () => {
    const first = await scanWith({ title: "high" });
    await scanWith({ title: "pass" });
    const again = await s.store.forAccount(account.id, (store) => new FindingsService(store).record(first.scan, report({ title: "high" })));
    expect(again).toEqual({ opened: 0, reopened: 0, resolved: 0, changed: 0 });
    expect((await one("title")).status).toBe("resolved");
  });
});

describe("findings from real scans", () => {
  it("the worker records findings with the report, and other accounts cannot see them", async () => {
    const r = await s.scans.request(account, "example.co.za", "manual");
    if (!r.ok) throw new Error(r.error);
    const done = await s.scans.run(r.scan.id);
    const report = done!.report as Report;
    const problems = report.checks.filter((c) => ["critical", "high", "medium", "low"].includes(c.severity));
    expect(problems.length).toBeGreaterThan(0);
    expect((await findings()).length).toBe(problems.length);

    const other = await s.store.account("org:other");
    const seen = await s.store.forAccount(other.id, (store) => store.findingsForSite(site.id));
    expect(seen).toEqual([]);
    const own = await s.store.forAccount(account.id, (store) => store.findingsForSite(site.id));
    expect(own.length).toBe(problems.length);
  });
});
