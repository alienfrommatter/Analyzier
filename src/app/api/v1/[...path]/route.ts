/**
 * /api/v1/... : the Analyzer API (Stack Standard §7).
 *   /api/v1/public/...  guest scanner (CORS for the analyzer-dashboard)
 *   /api/v1/staff/...   staff findings view (Core service token, staff services)
 *   everything else     service-to-service API (Core service token)
 * See src/lib/api/portal-api.ts, staff-api.ts and public-api.ts for the routes.
 */
import type { NextRequest } from "next/server";
import { getServices } from "@/lib/server/services";
import { credentialOf } from "@/lib/auth/callers";
import { clientIp, corsHeaders, json, readJson, safeError } from "@/lib/http/route-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ path: string[] }> };

async function handle(req: NextRequest, ctx: Ctx) {
  const path = (await ctx.params).path.join("/");
  const s = getServices();
  const isPublic = path === "public" || path.startsWith("public/");
  const cors = isPublic ? corsHeaders(req.headers.get("origin"), s.config.PUBLIC_ALLOWED_ORIGINS) : {};
  try {
    const body = await readJson(req);
    const isStaff = path === "staff" || path.startsWith("staff/");
    const r = isPublic
      ? await s.publicApi.handle(req.method, path, clientIp(req, s.config.TRUST_PROXY), body, req.headers.get("authorization"))
      : isStaff
        ? await s.staffApi.handle(req.method, path, credentialOf(req.headers), req.nextUrl.searchParams, req.headers.get("x-core-user-session"))
        : await s.portalApi.handle(req.method, path, credentialOf(req.headers), body, false, req.headers.get("x-core-user-session"));
    return json(r.status, r.body, cors);
  } catch (e) {
    return safeError(e, cors);
  }
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;

export async function OPTIONS(req: NextRequest) {
  const cors = corsHeaders(req.headers.get("origin"), getServices().config.PUBLIC_ALLOWED_ORIGINS);
  return new Response(null, { status: Object.keys(cors).length ? 204 : 403, headers: cors });
}
