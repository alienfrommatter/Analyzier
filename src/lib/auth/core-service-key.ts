/**
 * Checks Core service keys (the HiveNest service-to-service credential):
 *   X-Service-Principal-Key: hnsp_<8 hex>_<secret>
 * by asking Core: POST {CORE_IDENTITY_URL}/v1/auth/service-principals/validate
 * (Core-Identity-API app/service_principals.py). Core answers with the
 * principal's id, name and scopes; the name is the calling service.
 * Same pattern as Payments, CRM, Communications and Monitoring.
 *
 * Service keys are not bound to one organisation (org = null): the caller
 * names the organisation per request and needs the scope for it.
 *
 * Caching: a valid key is remembered for 60 s, a refused key for 30 s, by
 * SHA-256 of the key (the key itself is never stored or logged). Core being
 * unreachable is a CoreUnavailableError (503), never a silent pass.
 *
 * Used by: auth/callers.ts (wired in server/services.ts).
 */
import { createHash } from "node:crypto";
import { AuthError, type ServiceCaller } from "./service-token";

/** Core could not be asked (network, timeout, 5xx). */
export class CoreUnavailableError extends Error {}

const KEY = /^hnsp_[0-9a-f]{8}_[A-Za-z0-9_-]{16,200}$/;
const OK_TTL_MS = 60_000;
const BAD_TTL_MS = 30_000;
const MAX_ENTRIES = 1000;

type Entry = { until: number; caller: ServiceCaller | null };

export class CoreServiceKeyVerifier {
  private readonly cache = new Map<string, Entry>();

  constructor(
    private readonly coreUrl: string,
    private readonly send: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  static looksLikeKey(value: string): boolean {
    return KEY.test(value);
  }

  /** Throws AuthError for a refused key, CoreUnavailableError when Core cannot answer. */
  async verify(key: string): Promise<ServiceCaller> {
    if (!KEY.test(key)) throw new AuthError("malformed service key");
    const id = createHash("sha256").update(key).digest("hex");
    const hit = this.cache.get(id);
    if (hit && hit.until > this.now()) {
      if (!hit.caller) throw new AuthError("service key refused by Core (cached)");
      return hit.caller;
    }

    let res: Response;
    try {
      res = await this.send(`${this.coreUrl.replace(/\/+$/, "")}/v1/auth/service-principals/validate`, {
        method: "POST",
        headers: { "X-Service-Principal-Key": key, Accept: "application/json" },
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      throw new CoreUnavailableError("Core did not answer the service key check");
    }
    if (res.status === 401 || res.status === 403) {
      this.remember(id, null, BAD_TTL_MS);
      throw new AuthError("service key refused by Core");
    }
    if (!res.ok) throw new CoreUnavailableError(`Core answered ${res.status} to the service key check`);

    const body = (await res.json().catch(() => null)) as { name?: unknown; scopes?: unknown } | null;
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!name) throw new CoreUnavailableError("Core's service key answer had no name");
    const scopes = Array.isArray(body?.scopes) ? body.scopes.filter((s): s is string => typeof s === "string") : [];
    const caller: ServiceCaller = { service: name, scopes, org: null };
    this.remember(id, caller, OK_TTL_MS);
    return caller;
  }

  private remember(id: string, caller: ServiceCaller | null, ttl: number) {
    if (this.cache.size >= MAX_ENTRIES) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(id, { until: this.now() + ttl, caller });
  }
}
