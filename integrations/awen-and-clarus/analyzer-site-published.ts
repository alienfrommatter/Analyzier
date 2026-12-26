/**
 * AWEN / Clarus -> Analyzer: "a client website went live" notification.
 *
 * AWEN builds and deploys R1 client websites, so AWEN is the main caller:
 * call notifyAnalyzerSitePublished() after EVERY publish, once the deployment
 * has passed its verification (the site is really live). Clarus may use the
 * same helper. Drop this file into the calling app at src/lib/analyzer.ts.
 * Full brief for the AWEN team: AWEN_PUBLISH_BRIEF.md, next to this file.
 *
 * What it does: tells the Analyzer that a client's website was published.
 * The Analyzer checks it for free every time (it never counts toward the
 * client's 10 free checks), switches the client's portal widget on, and
 * shows the report there about a minute later (DECISION-008 §2.16-2.19).
 * A publish while a check of that website is running joins that check.
 *
 * Security:
 *  - Server-side only. Never import this into a client component: it reads a
 *    service key from the environment.
 *  - The key is the Core service key (hnsp_...) of principal "awen" (or "clarus")
 *    with scope "analyzer:write:scan". The Analyzer checks it with Core.
 *  - Fire-and-forget with a short timeout: publishing must never fail or hang
 *    because the Analyzer is down.
 *
 * Env:
 *  ANALYZER_API_BASE_URL   e.g. https://analyzer.hivenest.co.za
 *  ANALYZER_SERVICE_TOKEN  the Core service key, hnsp_... (secret store only, never commit it)
 */

export interface SitePublishedInput {
  /** Core organisation id of the client (same id the client portal uses). */
  orgId: string;
  /** Public address of the published website, e.g. https://www.example.co.za */
  url: string;
  /** Which service is calling (used in the link-back reference). */
  source: "awen" | "clarus";
  /** The caller's website/project id, so the Analyzer can link back. */
  projectId?: number | string;
  /** "business" (default) or "individual". */
  kind?: "business" | "individual";
  /** Client or brand name shown in the Analyzer. */
  displayName?: string;
}

export type SitePublishedResult =
  | { ok: true; status: "scan_started" | "check_in_progress" }
  | { ok: false; reason: string };

const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

export async function notifyAnalyzerSitePublished(input: SitePublishedInput): Promise<SitePublishedResult> {
  const base = process.env.ANALYZER_API_BASE_URL;
  const token = process.env.ANALYZER_SERVICE_TOKEN;
  if (!base || !token) {
    return { ok: false, reason: "Analyzer is not configured" };
  }
  if (!ORG_ID.test(input.orgId) || !input.url || input.url.length > 2048) {
    return { ok: false, reason: "Invalid organisation id or website address" };
  }

  try {
    const res = await fetch(`${base.replace(/\/+$/, "")}/api/v1/events/site-published`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        org: input.orgId,
        url: input.url,
        site_ref: input.projectId !== undefined ? `${input.source}:website:${input.projectId}` : undefined,
        kind: input.kind ?? "business",
        display_name: input.displayName,
      }),
      // The Analyzer answers straight away (202) and checks the site afterwards.
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });
    if (res.status === 202 || res.status === 200) {
      const data = (await res.json().catch(() => ({}))) as { status?: string };
      // Every publish is checked; a publish while a check is still running joins that check.
      return { ok: true, status: data.status === "check_in_progress" ? "check_in_progress" : "scan_started" };
    }
    return { ok: false, reason: `Analyzer answered ${res.status}` };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : "Network error" };
  }
}
