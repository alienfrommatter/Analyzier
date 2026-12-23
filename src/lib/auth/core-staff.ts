/**
 * HiveNest staff, through Core Identity (Staff CRM blueprint §6.1: Core is the
 * only login authority; no separate staff login). A staff member is a person
 * who, in Core:
 *   1. is an active user                     GET /v1/auth/me
 *   2. has two-step sign-in switched on      GET /v1/auth/mfa/status (totp_enabled)
 *      (Core then refuses their session until the code is entered, so every
 *      staff session here has passed the second factor, or a device Core trusts)
 *   3. is an active member of the HiveNest organisation (ANALYZER_STAFF_ORG_ID)
 *      whose role holds ANALYZER_STAFF_PERMISSION
 *                                            GET /v1/organisations/{org}/context
 * Default deny: no organisation configured = nobody is staff.
 *
 * Answers are cached 60 s (refusals 30 s) by SHA-256 of the session, never
 * the session. Core unreachable = CoreUnavailableError (503), never "staff".
 *
 * Used by: api/staff-api.ts (wired in server/services.ts).
 */
import { createHash } from "node:crypto";
import { CoreUnavailableError } from "./core-service-key";

export interface StaffMember {
  id: string;
  email: string;
  name: string | null;
}

export type StaffCheck =
  | { ok: true; staff: StaffMember }
  | { ok: false; reason: "signed_out" | "two_step_required" | "not_staff" | "not_configured" };

export interface StaffSource {
  check(session: string | null): Promise<StaffCheck>;
}

const SESSION = /^[A-Za-z0-9._~+/=-]{20,512}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class CoreStaffClient implements StaffSource {
  private readonly cache = new Map<string, { until: number; result: StaffCheck }>();

  constructor(
    private readonly coreUrl: string,
    private readonly staffOrg: string,
    private readonly permission = "analyzer.findings.view",
    private readonly send: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  async check(session: string | null): Promise<StaffCheck> {
    if (!UUID.test(this.staffOrg)) return { ok: false, reason: "not_configured" };
    if (!session || !SESSION.test(session)) return { ok: false, reason: "signed_out" };
    const key = createHash("sha256").update(session).digest("hex");
    const hit = this.cache.get(key);
    if (hit && hit.until > this.now()) return hit.result;

    const result = await this.ask(session);
    if (this.cache.size >= 1000) this.cache.clear();
    this.cache.set(key, { until: this.now() + (result.ok ? 60_000 : 30_000), result });
    return result;
  }

  private async ask(session: string): Promise<StaffCheck> {
    const me = await this.get<{ id?: string; email?: string; first_name?: string | null; status?: string }>("/v1/auth/me", session);
    if (me.status === 401 || me.status === 403) return { ok: false, reason: "signed_out" };
    const user = me.body;
    if (!user || user.status !== "active" || typeof user.id !== "string" || !UUID.test(user.id)) return { ok: false, reason: "signed_out" };

    const mfa = await this.get<{ totp_enabled?: boolean }>("/v1/auth/mfa/status", session);
    if (mfa.status === 401) return { ok: false, reason: "signed_out" };
    if (mfa.body?.totp_enabled !== true) return { ok: false, reason: "two_step_required" };

    const ctx = await this.get<{ status?: string; membership_status?: string; permission_keys?: unknown }>(`/v1/organisations/${this.staffOrg}/context`, session);
    if (ctx.status === 401) return { ok: false, reason: "signed_out" };
    if (ctx.status === 403 || ctx.status === 404) return { ok: false, reason: "not_staff" };
    const c = ctx.body;
    const allowed =
      c?.status === "active" &&
      c.membership_status === "active" &&
      Array.isArray(c.permission_keys) &&
      c.permission_keys.includes(this.permission);
    if (!allowed) return { ok: false, reason: "not_staff" };
    return { ok: true, staff: { id: user.id, email: String(user.email ?? ""), name: user.first_name ?? null } };
  }

  /** 401/403/404 are answers; anything else that isn't 200 means Core is not answering properly. */
  private async get<T>(path: string, session: string): Promise<{ status: number; body: T | null }> {
    let res: Response;
    try {
      res = await this.send(`${this.coreUrl.replace(/\/+$/, "")}${path}`, {
        headers: { Authorization: `Bearer ${session}`, Accept: "application/json" },
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      throw new CoreUnavailableError(`Core did not answer the staff check (${path})`);
    }
    if ([401, 403, 404].includes(res.status)) return { status: res.status, body: null };
    if (!res.ok) throw new CoreUnavailableError(`Core answered ${res.status} to the staff check`);
    return { status: res.status, body: (await res.json().catch(() => null)) as T | null };
  }
}
