/**
 * Calls from the Analyzer to other HiveNest services, with the Analyzer's
 * own Core service key (X-Service-Principal-Key, principal "analyzer").
 *
 * Communications (Communications repo, app/routes.py):
 *   POST {COMMUNICATIONS_URL}/v1/communications/messages        scope communications.send
 *   { message_type: "transactional", channel: "email", template_key, locale,
 *     recipient_reference: <email>, variables, correlation_id, business_reference, idempotency_key }
 *   The template must exist and be approved in Communications (404/409 otherwise).
 *   Used for Website Watch alerts to people signed in through Core (standalone);
 *   portal organisations keep the portal webhook (service/notifier.ts).
 *
 * Monitoring (Monitoring repo, app/routes.py):
 *   POST {MONITORING_URL}/v1/monitoring/ingest                  scope monitoring.ingest
 *   { event_id, component_key, check_key, status: healthy|degraded|unhealthy|unknown, metric_value, observed_at }
 *   The component and its checks must be registered in Monitoring first.
 *   Used by the worker: a heartbeat every 5 minutes, and failed checks.
 *
 * Both are best-effort: a delivery failure is logged (never the key) and
 * never fails a check or loses a stored alert. Destinations are fixed
 * configuration, never taken from a request.
 *
 * Used by: server/services.ts (wiring) and src/worker.ts (Monitoring).
 */
import { randomUUID } from "node:crypto";
import type { GraderStore, Site } from "./store";
import type { Notifier, WatchEventOut } from "./watch-service";

export interface ServiceLink {
  url: string;
  key: string;
}

export type Send = typeof fetch;

async function post(link: ServiceLink, path: string, body: unknown, send: Send): Promise<Response> {
  return send(`${link.url.replace(/\/+$/, "")}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", "X-Service-Principal-Key": link.key },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
}

const configured = (l: ServiceLink | null): l is ServiceLink => !!l && !!l.url && !!l.key;

// ---------------------------------------------------------------- Communications

export const WATCH_ALERT_TEMPLATE = "analyzer.website_watch_alert";

/** Website Watch alerts by email for people signed in through Core. */
export function communicationsNotifier(store: GraderStore, link: ServiceLink | null, template = WATCH_ALERT_TEMPLATE, send: Send = fetch): Notifier {
  return async (site: Site, event: WatchEventOut) => {
    if (!configured(link)) return;
    const account = await store.accountById(site.accountId);
    if (!account?.externalRef.startsWith("core-user:") || !account.contactEmail) return;
    const res = await post(link, "/v1/communications/messages", {
      message_type: "transactional",
      channel: "email",
      template_key: template,
      locale: "en",
      recipient_reference: account.contactEmail,
      variables: {
        website: site.url,
        what_happened: event.message,
        severity: event.severity,
        page: event.url ?? site.url,
      },
      correlation_id: `analyzer-site-${site.id}`,
      business_reference: `website_watch:${site.id}`,
      // Stable per stored alert, so a retry is never a second email.
      idempotency_key: `analyzer-watch-${event.id ?? randomUUID()}`,
    }, send);
    if (!res.ok) {
      console.warn("[communications] watch alert not accepted", { site_id: site.id, kind: event.kind, http: res.status });
      return;
    }
    const body = (await res.json().catch(() => null)) as { message?: { status?: string }; attempt?: { outcome?: string } } | null;
    // Communications is honest about delivery (Phase 1: no provider yet -> failed/provider_not_configured).
    if (body?.message?.status === "failed") console.warn("[communications] watch alert accepted but not delivered", { site_id: site.id, outcome: body.attempt?.outcome ?? "unknown" });
  };
}

/** Several notifiers in turn; one failing does not stop the others. */
export function allNotifiers(...list: Notifier[]): Notifier {
  return async (site, event) => {
    for (const n of list) {
      try {
        await n(site, event);
      } catch (e) {
        console.warn("[watch] a notifier failed", { site_id: site.id, reason: e instanceof Error ? e.message.slice(0, 120) : "unknown" });
      }
    }
  };
}

// ---------------------------------------------------------------- Monitoring

export type HealthStatus = "healthy" | "degraded" | "unhealthy" | "unknown";

export class MonitoringReporter {
  constructor(
    private readonly link: ServiceLink | null,
    private readonly componentKey = "analyzer",
    private readonly send: Send = fetch,
  ) {}

  get enabled(): boolean {
    return configured(this.link);
  }

  /** One observation. Never throws. */
  async report(checkKey: string, status: HealthStatus, metric: number | null = null): Promise<boolean> {
    if (!configured(this.link)) return false;
    try {
      const res = await post(this.link, "/v1/monitoring/ingest", {
        event_id: `analyzer-${randomUUID()}`,
        component_key: this.componentKey,
        check_key: checkKey,
        status,
        metric_value: metric,
        observed_at: new Date().toISOString(),
      }, this.send);
      if (!res.ok) console.warn("[monitoring] observation not accepted", { check: checkKey, http: res.status });
      return res.ok;
    } catch (e) {
      console.warn("[monitoring] could not reach Monitoring", { check: checkKey, reason: e instanceof Error ? e.message.slice(0, 120) : "unknown" });
      return false;
    }
  }
}
