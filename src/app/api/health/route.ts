/** Liveness: the process is up. No database call, no details. */
export const dynamic = "force-dynamic";
export function GET() {
  return Response.json({ status: "ok", service: "analyzer" }, { headers: { "Cache-Control": "no-store" } });
}
