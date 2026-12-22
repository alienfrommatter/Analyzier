/**
 * Checks HiveNest service tokens (machine identities issued by Core):
 * RS256 JWTs verified against Core's public keys (JWKS). Only the
 * signature, expiry, issuer and scopes decide; nothing in the request body.
 *
 * Claims used: service (or sub) = calling service, scope = space-separated
 * permissions, org = organisation when the token is for one org only.
 * Called by: api/portal-api.ts.
 */
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

export interface ServiceCaller {
  service: string;
  scopes: string[];
  org: string | null;
}

export class AuthError extends Error {}

export class ServiceTokenVerifier {
  constructor(private readonly keys: JWTVerifyGetKey, private readonly issuer: string | null = null) {}

  /** For Core's planned token service; Core today issues service keys (auth/core-service-key.ts). */
  static fromJwks(jwksUrl: string, issuer: string | null): ServiceTokenVerifier {
    return new ServiceTokenVerifier(createRemoteJWKSet(new URL(jwksUrl), { timeoutDuration: 5000, cooldownDuration: 30_000 }), issuer);
  }

  /** Throws AuthError for anything but a valid, unexpired, correctly signed token. */
  async verify(authorization: string | null): Promise<ServiceCaller> {
    const m = /^Bearer\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(authorization?.trim() ?? "");
    if (!m) throw new AuthError("missing token");
    let payload;
    try {
      ({ payload } = await jwtVerify(m[1], this.keys, { algorithms: ["RS256"], clockTolerance: 30, requiredClaims: ["exp"] }));
    } catch {
      throw new AuthError("invalid token");
    }
    // Issuer: checked whenever the token states one (older Core tokens carry none).
    if (payload.iss !== undefined && this.issuer && String(payload.iss).replace(/\/+$/, "") !== this.issuer.replace(/\/+$/, "")) {
      throw new AuthError("wrong issuer");
    }
    const service = String(payload.service ?? payload.sub ?? "");
    if (!service) throw new AuthError("no service");
    const scopes = typeof payload.scope === "string" ? payload.scope.split(/\s+/).filter(Boolean) : [];
    const org = typeof payload.org === "string" ? payload.org : null;
    return { service, scopes, org };
  }
}
