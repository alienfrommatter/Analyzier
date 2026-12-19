/**
 * Sends Website Watch alerts to the client portal, so the client sees them
 * on their dashboard (and the portal can email/SMS them).
 *   POST {CLIENT_PORTAL_WEBHOOK_URL}
 *   Authorization: Bearer {ANALYZER_PORTAL_TOKEN}
 *   { event: "website_watch.alert", event_id, org, site_id, site_url, alert, sent_at }
 * Only sites owned by a portal organisation ("org:..." accounts) are sent.
 * event_id lets the portal drop duplicates (blueprint 14 §19.2).
 *
 * Called by: watch-service.ts (wired in server/services.ts).
 * Security: destination is fixed configuration, never from a request; TLS
 * is verified (default fetch); the token is never logged.
 */
import { randomUUID } from "node:crypto";
import type { GraderStore, Site } from "./store";
import type { Notifier } from "./watch-service";

export function portalNotifier(store: GraderStore, webhookUrl: string, token: string, send: typeof fetch = fetch): Notifier {
  return async (site: Site, event) => {
    if (!webhookUrl || !token) return; // not configured: alerts stay visible through the API
    const account = await store.accountById(site.accountId);
    const ref = account?.externalRef ?? "";
    if (!ref.startsWith("org:")) return;
    const res = await send(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        event: "website_watch.alert",
        event_id: randomUUID(),
        org: ref.slice(4),
        site_id: site.id,
        site_url: site.url,
        alert: { kind: event.kind, severity: event.severity, message: event.message, url: event.url },
        sent_at: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) console.warn("[watch] portal alert delivery failed", { site_id: site.id, kind: event.kind, http: res.status });
  };
}
