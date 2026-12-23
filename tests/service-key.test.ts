import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { PortalApi } from "@/lib/api/portal-api";
import { StaffApi } from "@/lib/api/staff-api";
import { credentialOf, ServiceCallers } from "@/lib/auth/callers";
import { CoreServiceKeyVerifier, CoreUnavailableError } from "@/lib/auth/core-service-key";
import { AuthError } from "@/lib/auth/service-token";
import { safeError } from "@/lib/http/route-helpers";
import { services, tokenKit } from "./helpers";

const key = (service: string) => `hnsp_${Buffer.from(service).toString("hex").padEnd(8, "0").slice(0, 8)}_${"s".repeat(64)}`;

/** Stands in for Core's POST /v1/auth/service-principals/validate (Core-Identity-API). */
function fakeCore(principals: Record<string, { name: string; scopes: string[] }>, state = { down: false }) {
  const calls: { url: string; key: string | null }[] = [];
  const send = (async (url: string, init: RequestInit) => {
    const k = new Headers(init.headers).get("X-Service-Principal-Key");
    calls.push({ url: String(url), key: k });
    if (state.down) throw new TypeError("fetch failed");
    const p = k ? principals[k] : undefined;
    if (!p) return new Response(JSON.stringify({ detail: "Service authentication required." }), { status: 401 });
    return new Response(JSON.stringify({ principal_id: "0b9f4c2e-0000-4000-8000-000000000001", ...p }), { status: 200 });
  }) as typeof fetch;
  return { send, calls, state };
}

describe("Core service keys", () => {
  const portal = key("portal");
  const core = fakeCore({ [portal]: { name: "client-portal", scopes: ["analyzer:read:report"] } });

  it("asks Core, returns the service and its scopes, and remembers the answer", async () => {
    let t = 0;
    const v = new CoreServiceKeyVerifier("https://core.test/", core.send, () => t);
    expect(await v.verify(portal)).toEqual({ service: "client-portal", scopes: ["analyzer:read:report"], org: null });
    expect(core.calls.at(-1)).toEqual({ url: "https://core.test/v1/auth/service-principals/validate", key: portal });
    const before = core.calls.length;
    await v.verify(portal);
    expect(core.calls.length).toBe(before); // cached
    t += 61_000;
    await v.verify(portal);
    expect(core.calls.length).toBe(before + 1); // asked again after a minute
  });

  it("refuses unknown and malformed keys; malformed ones never reach Core", async () => {
    const v = new CoreServiceKeyVerifier("https://core.test", core.send);
    await expect(v.verify(key("nobody"))).rejects.toBeInstanceOf(AuthError);
    const before = core.calls.length;
    await expect(v.verify("hnsp_short")).rejects.toBeInstanceOf(AuthError);
    await expect(v.verify(key("nobody"))).rejects.toBeInstanceOf(AuthError); // refusal cached
    expect(core.calls.length).toBe(before);
  });

  it("Core being down is 'unavailable' (503), never a pass", async () => {
    const down = fakeCore({ [portal]: { name: "client-portal", scopes: [] } }, { down: true });
    const v = new CoreServiceKeyVerifier("https://core.test", down.send);
    await expect(v.verify(portal)).rejects.toBeInstanceOf(CoreUnavailableError);
    const r = safeError(new CoreUnavailableError("x"));
    expect(r.status).toBe(503);
    expect(r.headers.get("retry-after")).toBe("30");
  });

  it("reads the key from X-Service-Principal-Key first, then Authorization", () => {
    expect(credentialOf(new Headers({ "X-Service-Principal-Key": portal, Authorization: "Bearer x" }))).toBe(portal);
    expect(credentialOf(new Headers({ Authorization: `Bearer ${portal}` }))).toBe(`Bearer ${portal}`);
  });
});

describe("the APIs with Core service keys", () => {
  const ok = key("portal");
  const noScope = key("noscope");
  const stranger = key("strange");
  const staff = key("staffcrm");
  const core = fakeCore({
    [ok]: { name: "client-portal", scopes: ["analyzer:read:report", "analyzer:write:scan"] },
    [noScope]: { name: "client-portal", scopes: [] },
    [stranger]: { name: "storefront", scopes: ["analyzer:read:report"] },
    [staff]: { name: "staff-crm", scopes: ["analyzer:read:findings"] },
  });

  it("the portal API accepts a portal key with the scope, and nothing else", async () => {
    const s = await services();
    const api = new PortalApi({ tokens: new ServiceCallers(new CoreServiceKeyVerifier("https://core.test", core.send), null), store: s.store, scoped: s.scoped });
    expect((await api.handle("GET", "/orgs/acme/widget", ok, null)).status).toBe(200);
    expect((await api.handle("GET", "/orgs/acme/widget", `Bearer ${ok}`, null)).status).toBe(200);
    for (const c of [noScope, stranger, key("unknown"), null]) expect((await api.handle("GET", "/orgs/acme/widget", c, null)).status).toBe(401);
  });

  it("signed tokens are refused unless Core's public keys are configured", async () => {
    const s = await services();
    const kit = await tokenKit();
    const jwt = await kit.sign({ service: "client-portal", scope: "analyzer:read:report" });
    const keysOnly = new PortalApi({ tokens: new ServiceCallers(new CoreServiceKeyVerifier("https://core.test", core.send), null), store: s.store, scoped: s.scoped });
    expect((await keysOnly.handle("GET", "/orgs/acme/widget", jwt, null)).status).toBe(401);
    const both = new PortalApi({ tokens: new ServiceCallers(new CoreServiceKeyVerifier("https://core.test", core.send), kit.verifier), store: s.store, scoped: s.scoped });
    expect((await both.handle("GET", "/orgs/acme/widget", jwt, null)).status).toBe(200);
  });

  it("the staff API accepts a staff key, and refuses the portal's", async () => {
    const s = await services();
    const api = new StaffApi({ tokens: new ServiceCallers(new CoreServiceKeyVerifier("https://core.test", core.send), null), store: s.store, staff: { check: async () => ({ ok: false, reason: "not_configured" }) } });
    expect((await api.handle("GET", "/staff/findings", staff, new URLSearchParams())).status).toBe(200);
    expect((await api.handle("GET", "/staff/findings", ok, new URLSearchParams())).status).toBe(401);
  });
});
