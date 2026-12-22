/**
 * One place that decides who a service caller is, whichever credential it
 * brings:
 *   - a Core service key (X-Service-Principal-Key, or "Bearer hnsp_...")
 *     checked by Core (auth/core-service-key.ts): what Core issues today;
 *   - a signed service token (RS256 JWT) checked against Core's public keys
 *     (auth/service-token.ts): only when CORE_JWKS_URL is set, for Core's
 *     planned token service.
 * Anything else is refused.
 *
 * Used by: api/portal-api.ts and api/staff-api.ts (wired in server/services.ts).
 */
import { CoreServiceKeyVerifier } from "./core-service-key";
import { AuthError, type ServiceCaller, type ServiceTokenVerifier } from "./service-token";

export interface CallerVerifier {
  /** `credential` is the Authorization header, or the service key header. */
  verify(credential: string | null): Promise<ServiceCaller>;
}

export class ServiceCallers implements CallerVerifier {
  constructor(
    private readonly keys: CoreServiceKeyVerifier | null,
    private readonly tokens: ServiceTokenVerifier | null,
  ) {}

  async verify(credential: string | null): Promise<ServiceCaller> {
    const raw = (credential ?? "").trim();
    const value = raw.replace(/^Bearer\s+/i, "");
    if (this.keys && CoreServiceKeyVerifier.looksLikeKey(value)) return this.keys.verify(value);
    if (this.tokens && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)) return this.tokens.verify(`Bearer ${value}`);
    throw new AuthError(raw ? "unrecognised credential" : "missing credential");
  }
}

/** The credential a request brings: the service key header first, then Authorization. */
export function credentialOf(headers: Headers): string | null {
  return headers.get("x-service-principal-key") ?? headers.get("authorization");
}
