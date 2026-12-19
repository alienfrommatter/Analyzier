import { describe, expect, it } from "vitest";
import { PublicApi } from "@/lib/api/public-api";
import { services } from "./helpers";

async function setup(limit = 10) {
  const s = await services(undefined, { freeScanLimit: limit });
  return { ...s, api: new PublicApi({ store: s.store, plans: s.plans, scans: s.scans, guestSecret: "test-secret-0123456789" }) };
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
