import { describe, expect, it } from "vitest";
import { PublicApi } from "@/lib/api/public-api";
import { services } from "./helpers";

async function setup(limit = 10) {
  const s = await services(undefined, { freeScanLimit: limit });
  return { ...s, api: new PublicApi({ store: s.store, scoped: s.scoped, guestSecret: "test-secret-0123456789" }) };
}

describe("public (guest) scanner", () => {
  it("guest checks a site, then reads the free report by its token", async () => {
    const { api, scans, queue } = await setup();
    const start = await api.handle("POST", "/public/scans", "203.0.113.9", { url: "example.co.za" });
    expect(start.status).toBe(202);
    const token = (start.body as { token: string }).token;
    expect(token).toMatch(/^[0-9a-f-]{36}$/);
    await scans.run(queue.ids[0]);
    const r = await api.handle("GET", `/public/scans/${token}`, "198.51.100.1", null);
    expect(r.body).toMatchObject({ plan: "free", locked: { message: expect.any(String) } });
    expect((r.body as any).problems.every((p: any) => p.how_to_fix === undefined)).toBe(true);
  });

  it("never stores the IP itself", async () => {
    const { api, db } = await setup();
    await api.handle("POST", "/public/scans", "203.0.113.9", { url: "example.co.za" });
    const accounts = await db.query.accounts.findMany();
    expect(JSON.stringify(accounts)).not.toContain("203.0.113.9");
    expect(accounts[0].externalRef).toMatch(/^standalone:guest-[0-9a-f]{32}$/);
  });

  it("rate limits bursts from one address", async () => {
    const { api } = await setup();
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await api.handle("POST", "/public/scans", "1.2.3.4", { url: `site${i}.co.za` })).status);
    expect(codes.slice(0, 5).every((c) => c === 202)).toBe(true);
    expect(codes[5]).toBe(429);
  });

  it("guests have the free allowance", async () => {
    const { api } = await setup(1);
    await api.handle("POST", "/public/scans", "1.2.3.4", { url: "a.co.za" });
    const r = await api.handle("POST", "/public/scans", "1.2.3.4", { url: "b.co.za" });
    expect(r.status).toBe(402);
  });

  it("unknown or malformed tokens are 404", async () => {
    const { api } = await setup();
    expect((await api.handle("GET", "/public/scans/00000000-0000-4000-8000-000000000000", "x", null)).status).toBe(404);
    expect((await api.handle("GET", "/public/scans/1", "x", null)).status).toBe(404);
  });
});

// ---------------------------------------------------------------- Core sign-in
import { CoreUserClient } from "@/lib/auth/core-user";

const ALICE = "11111111-2222-4333-8444-555555555555";
const ORG = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const SESSION = "Bearer " + "a".repeat(43);

/** Stands in for Core-Identity-API: /v1/auth/me, /v1/organisations and /{id}/services. */
function fakeCoreUsers(state: { signedIn: boolean; services: unknown[]; down?: boolean }) {
  const calls: string[] = [];
  const send = (async (url: string, init: RequestInit) => {
    const path = new URL(String(url)).pathname;
    calls.push(path);
    if (state.down) throw new TypeError("fetch failed");
    if (new Headers(init.headers).get("Authorization") !== SESSION || !state.signedIn) return new Response("{}", { status: 401 });
    const body =
      path === "/v1/auth/me" ? { id: ALICE, email: "alice@example.test", first_name: "Alice", status: "active" }
      : path === "/v1/organisations" ? [{ id: ORG, name: "Alice Ltd", slug: "alice", status: "active" }]
      : path === `/v1/organisations/${ORG}/services` ? state.services
      : null;
    return body === null ? new Response("{}", { status: 404 }) : new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  return { send, calls };
}

const analyzerSub = (status = "active", end: string | null = null) => [
  { service_id: ORG, service_code: "analyzer", service_name: "Analyzer", instances: [], subscriptions: [{ id: ORG, status, started_at: null, current_period_end: end, plan: {}, entitlements: [] }] },
];

async function signedInSetup(state: { signedIn: boolean; services: unknown[]; down?: boolean }) {
  const s = await services(undefined, { freeScanLimit: 10 });
  const core = fakeCoreUsers(state);
  const users = new CoreUserClient("https://core.test", ["analyzer"], core.send);
  return { ...s, core, api: new PublicApi({ store: s.store, scoped: s.scoped, guestSecret: "test-secret-0123456789", users }) };
}

describe("public scanner: people signed in through Core", () => {
  it("a signed-in person without the Analyzer in Core gets their own free account", async () => {
    const { api } = await signedInSetup({ signedIn: true, services: [] });
    const me = await api.handle("GET", "/public/me", "203.0.113.9", null, SESSION);
    expect(me.body).toMatchObject({ signed_in: true, email: "alice@example.test", plan: "free", allowance: { limit: 10 } });
    expect((await api.handle("GET", "/public/me", "203.0.113.9", null)).body).toEqual({ signed_in: false });
  });

  it("an Analyzer subscription in Core gives the paid plan and the exact faults, to that person only", async () => {
    const { api, scans, queue, db } = await signedInSetup({ signedIn: true, services: analyzerSub() });
    const start = await api.handle("POST", "/public/scans", "203.0.113.9", { url: "example.co.za" }, SESSION);
    expect(start.status).toBe(202);
    const token = (start.body as { token: string }).token;
    await scans.run(queue.ids[0]);
    const mine = await api.handle("GET", `/public/scans/${token}`, "203.0.113.9", null, SESSION);
    expect(mine.body).toMatchObject({ plan: "paid", allowance: { plan: "paid", limit: null } });
    const theirs = await api.handle("GET", `/public/scans/${token}`, "198.51.100.1", null);
    expect(theirs.body).toMatchObject({ plan: "free", allowance: null });
    const acc = (await db.query.accounts.findMany()).find((a) => a.externalRef === `core-user:${ALICE}`)!;
    expect(acc).toMatchObject({ plan: "paid", planSource: "core" });
  });

  it("the 'analyzer.unlimited' entitlement also unlocks paid; a lapsed subscription does not", async () => {
    const ent = [{ service_code: "bundle", subscriptions: [{ status: "active", current_period_end: null, entitlements: [{ entitlement_key: "analyzer.unlimited", value: 1 }] }] }];
    expect((await (await signedInSetup({ signedIn: true, services: ent })).api.handle("GET", "/public/me", "1.1.1.1", null, SESSION)).body).toMatchObject({ plan: "paid" });
    const lapsed = analyzerSub("active", "2020-01-01T00:00:00Z");
    expect((await (await signedInSetup({ signedIn: true, services: lapsed })).api.handle("GET", "/public/me", "1.1.1.1", null, SESSION)).body).toMatchObject({ plan: "free" });
    const cancelled = analyzerSub("cancelled");
    expect((await (await signedInSetup({ signedIn: true, services: cancelled })).api.handle("GET", "/public/me", "1.1.1.1", null, SESSION)).body).toMatchObject({ plan: "free" });
  });

  it("when Core stops showing the Analyzer, the account drops back to free", async () => {
    const state = { signedIn: true, services: analyzerSub() as unknown[] };
    const s = await services(undefined, { freeScanLimit: 10 });
    let t = 0;
    const users = new CoreUserClient("https://core.test", ["analyzer"], fakeCoreUsers(state).send, () => t);
    const api = new PublicApi({ store: s.store, scoped: s.scoped, guestSecret: "test-secret-0123456789", users });
    expect((await api.handle("GET", "/public/me", "1.1.1.1", null, SESSION)).body).toMatchObject({ plan: "paid" });
    state.services = [];
    t += 61_000;
    expect((await api.handle("GET", "/public/me", "1.1.1.1", null, SESSION)).body).toMatchObject({ plan: "free" });
  });

  it("an ended Core session is a 401, never a quiet guest; Core down is unavailable", async () => {
    const { api } = await signedInSetup({ signedIn: false, services: [] });
    expect((await api.handle("POST", "/public/scans", "1.1.1.1", { url: "example.co.za" }, SESSION)).status).toBe(401);
    const down = await signedInSetup({ signedIn: true, services: [], down: true });
    await expect(down.api.handle("GET", "/public/me", "1.1.1.1", null, SESSION)).rejects.toThrow(/Core did not answer/);
  });
});
