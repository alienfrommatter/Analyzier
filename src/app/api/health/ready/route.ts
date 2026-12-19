/** Readiness: the database answers. Failure detail is logged, never returned. */
import { sql } from "drizzle-orm";
import { getServices } from "@/lib/server/services";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await getServices().db.execute(sql`select 1`);
    return Response.json({ status: "ready" }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("[health] database not ready:", e instanceof Error ? e.message : "unknown");
    return Response.json({ status: "not_ready" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
