/**
 * Signed-in people on the public scanner, through Core Identity (the only
 * login authority; the Analyzer keeps no passwords or sessions of its own).
 *
 * The caller brings a Core session token (Authorization: Bearer ...):
 *   GET {CORE}/v1/auth/me                            -> who it is (401 = not signed in)
 *   GET {CORE}/v1/organisations                      -> organisations they belong to
 *   GET {CORE}/v1/organisations/{id}/services        -> Core's plan/subscription/entitlement chain
 * The paid plan comes from Core: an active subscription to the Analyzer
 * service (service_code in ANALYZER_CORE_SERVICE_CODES), or an entitlement
 * "analyzer.unlimited" with a non-zero value, in any of their organisations.
 * Core owns that data; the Analyzer only reads it (blueprint 14 §3.5).
 *
 * Answers are cached for 60 s by SHA-256 of the token (never the token).
 * Core unreachable = CoreUnavailableError (503), never "signed in".
 *
 * Used by: api/public-api.ts (wired in server/services.ts).
 */
import { createHash } from "node:crypto";
import { CoreUnavailableError } from "./core-service-key";

export interface CoreUser {
  id: string;
  email: string;
  firstName: string | null;
  /** Paid through Core (subscription or entitlement), with when it ends if known. */
  paid: boolean;
  paidUntil: Date | null;
  /** The organisation that carries the paid plan, if any. */
  paidOrg: string | null;
}

export interface CoreUserSource {
  user(authorization: string | null): Promise<CoreUser | null>;
}

const TOKEN = /^[A-Za-z0-9._~+/=-]{20,512}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIVE = new Set(["active", "trialing", "trial"]);
const TTL_MS = 60_000;
const MAX_ORGS = 10;

type Sub = { status?: string; current_period_end?: string | null; entitlements?: { entitlement_key?: string; value?: number | null }[] };
type Block = { service_code?: string | null; subscriptions?: Sub[] };

export class CoreUserClient implements CoreUserSource {
  private readonly cache = new Map<string, { until: number; user: CoreUser | null }>();

  constructor(
    private readonly coreUrl: string,
    private readonly serviceCodes: string[] = ["analyzer"],
    private readonly send: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  async user(authorization: string | null): Promise<CoreUser | null> {
    const token = /^Bearer\s+(\S+)$/i.exec(authorization?.trim() ?? "")?.[1];
    if (!token || !TOKEN.test(token)) return null;
    const id = createHash("sha256").update(token).digest("hex");
    const hit = this.cache.get(id);
    if (hit && hit.until > this.now()) return hit.user;

    const me = await this.get<{ id?: string; email?: string; first_name?: string | null; status?: string }>("/v1/auth/me", token);
    let user: CoreUser | null = null;
    if (me && typeof me.id === "string" && UUID.test(me.id) && (me.status ?? "active") === "active") {
      user = { id: me.id.toLowerCase(), email: String(me.email ?? ""), firstName: me.first_name ?? null, paid: false, paidUntil: null, paidOrg: null };
      Object.assign(user, await this.entitlement(token));
    }
    if (this.cache.size >= 1000) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(id, { until: this.now() + TTL_MS, user });
    return user;
  }

  /** Paid if any of the user's organisations has the Analyzer in Core. */
  private async entitlement(token: string): Promise<Pick<CoreUser, "paid" | "paidUntil" | "paidOrg">> {
    const orgs = (await this.get<{ id?: string; status?: string }[]>("/v1/organisations", token)) ?? [];
    for (const org of orgs.slice(0, MAX_ORGS)) {
      if (typeof org.id !== "string" || !UUID.test(org.id) || (org.status ?? "active") !== "active") continue;
      // 403/404: the user's role cannot read the organisation's services; skip it.
      const blocks = (await this.get<Block[]>(`/v1/organisations/${org.id}/services`, token, true)) ?? [];
      for (const b of blocks) {
        const isAnalyzer = this.serviceCodes.includes(String(b.service_code ?? "").toLowerCase());
        for (const s of b.subscriptions ?? []) {
          if (!LIVE.has(String(s.status ?? "").toLowerCase())) continue;
          const end = s.current_period_end ? new Date(s.current_period_end) : null;
          if (end && !(end.getTime() > this.now())) continue;
          const unlimited = (s.entitlements ?? []).some((e) => e.entitlement_key === "analyzer.unlimited" && e.value !== 0);
          if (isAnalyzer || unlimited) return { paid: true, paidUntil: end, paidOrg: org.id.toLowerCase() };
        }
      }
    }
    return { paid: false, paidUntil: null, paidOrg: null };
  }

  /** GET from Core with the user's token. 401 → null (not signed in); optional 403/404 → null. */
  private async get<T>(path: string, token: string, optional = false): Promise<T | null> {
    let res: Response;
    try {
      res = await this.send(`${this.coreUrl.replace(/\/+$/, "")}${path}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      throw new CoreUnavailableError(`Core did not answer ${path.split("/").slice(0, 4).join("/")}`);
    }
    if (res.status === 401) return null;
    if (optional && (res.status === 403 || res.status === 404)) return null;
    if (!res.ok) throw new CoreUnavailableError(`Core answered ${res.status}`);
    return (await res.json().catch(() => null)) as T | null;
  }
}
