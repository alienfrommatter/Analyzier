/**
 * Readiness: the database answers AND the app is not connected as a
 * superuser (a superuser silently skips row-level security, so the
 * tenant wall would be gone). Details are logged, never returned.
 */
import { sql } from "drizzle-orm";
import { getServices } from "@/lib/server/services";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "Cache-Control": "no-store" };

export async function GET() {
  try {
    const rows = (await getServices().db.execute(sql`select rolsuper from pg_roles where rolname = current_user`)) as unknown as
      | { rows?: { rolsuper: boolean }[] }
      | { rolsuper: boolean }[];
    const list = Array.isArray(rows) ? rows : rows.rows ?? [];
    if (list[0]?.rolsuper) {
      console.error("[health] connected as a database superuser: row-level security is bypassed. Use the analyzer app account.");
      return Response.json({ status: "not_ready" }, { status: 503, headers });
    }
    return Response.json({ status: "ready" }, { headers });
  } catch (e) {
    console.error("[health] database not ready:", e instanceof Error ? e.message : "unknown");
    return Response.json({ status: "not_ready" }, { status: 503, headers });
  }
}
