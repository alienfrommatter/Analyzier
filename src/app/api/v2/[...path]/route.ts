/**
 * /api/v2/... : compatibility alias for the PHP client-portal drop-ins built
 * against the PHP Analyzer. Same handler as /api/v1, except POST /scans
 * waits (up to 120 s) for the finished report, as the PHP version did.
 * Retire once the Client Portal is rebuilt in Next.js and uses /api/v1.
 */
import type { NextRequest } from "next/server";
import { credentialOf } from "@/lib/auth/callers";
import { getServices } from "@/lib/server/services";
import { json, readJson, safeError } from "@/lib/http/route-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 150;

async function handle(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  try {
    const path = (await ctx.params).path.join("/");
    const r = await getServices().portalApi.handle(req.method, path, credentialOf(req.headers), await readJson(req), true, req.headers.get("x-core-user-session"));
    return json(r.status, r.body);
  } catch (e) {
    return safeError(e);
  }
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;
