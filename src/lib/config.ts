/**
 * Environment settings, checked once with zod. A missing or malformed value
 * stops start-up with a clear message instead of failing later.
 * Security: server-only; values never reach the browser. See .env.example.
 */
import "server-only";
import { z } from "zod";

const list = (fallback: string) =>
  z.string().default(fallback).transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean));

const schema = z.object({
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  CORE_AUTH_URL: z.string().url(),
  /** Expected token issuer; checked when the token carries one. */
  CORE_ISSUER: z.string().optional(),
  /** Only if Core publishes signed service tokens; Core today uses service keys. */
  /** Core service codes that mean "the Analyzer" in an organisation's subscriptions (paid plan). */
  ANALYZER_CORE_SERVICE_CODES: list("analyzer"),
  CORE_JWKS_URL: z.string().url().optional().or(z.literal("").transform(() => undefined)),
  PAGESPEED_API_KEY: z.string().default(""),
  /** Real-browser test in the worker (Chromium through the guarded proxy). */
  ANALYZER_BROWSER: z.enum(["on", "off"]).default("on").transform((v) => v === "on"),
  /** Our own Lighthouse when Google's PageSpeed test is unavailable (needs ANALYZER_BROWSER=on). */
  ANALYZER_LIGHTHOUSE: z.enum(["on", "off"]).default("on").transform((v) => v === "on"),
  /** Chromium binary; empty = the one installed for playwright-core. */
  ANALYZER_BROWSER_PATH: z.string().default(""),
  GRADER_FREE_SCAN_LIMIT: z.coerce.number().int().min(1).default(10),
  GRADER_FREE_SCAN_PERIOD: z.enum(["lifetime", "month"]).default("lifetime"),
  /** Days results are kept before the daily clean-up deletes them (DECISION-008 §2.13: 2 years). At least 30. */
  ANALYZER_RETENTION_DAYS: z.coerce.number().int().min(30).max(3650).default(730),
  GRADER_PORTAL_PAID_PACKAGES: list("business,business-plus,business-pro,ecosystem,full-service"),
  /** The Analyzer's own Core service key (hnsp_...), for calls to Communications, Monitoring and CRM. */
  ANALYZER_SERVICE_KEY: z.string().default(""),
  /** Communications service (Watch alert emails to signed-in people); empty = off. */
  COMMUNICATIONS_URL: z.string().default(""),
  ANALYZER_ALERT_TEMPLATE: z.string().default("analyzer.website_watch_alert"),
  /** Monitoring service (worker heartbeat and failed checks); empty = off. */
  MONITORING_URL: z.string().default(""),
  MONITORING_COMPONENT_KEY: z.string().default("analyzer"),
  /** Core organisation id of HiveNest itself: its members with the permission below are staff. Empty = no staff sign-in. */
  ANALYZER_STAFF_ORG_ID: z.string().default(""),
  ANALYZER_STAFF_PERMISSION: z.string().regex(/^[a-z_]+(\.[a-z_]+)+$/).default("analyzer.findings.view"),
  /** CRM (Crm-Api) base, for "add this problem to the task list"; empty = off. */
  CRM_URL: z.string().default(""),
  /**
   * "on": "Fix now" problems on websites AWEN publishes become staff CRM tasks automatically,
   * through CRM's Analyzer intake route with ANALYZER_SERVICE_KEY (scope crm.task.from_finding)
   * (DECISION-008 §2.19). Does nothing until CRM_URL and ANALYZER_SERVICE_KEY are set.
   */
  CRM_AUTO_TASKS: z.enum(["on", "off"]).default("on").transform((v) => v === "on"),
  CLIENT_PORTAL_WEBHOOK_URL: z.string().default(""),
  ANALYZER_PORTAL_TOKEN: z.string().default(""),
  /** Browser origins allowed to call the public scanner API (e.g. the analyzer-dashboard). */
  PUBLIC_ALLOWED_ORIGINS: list(""),
  /** Secret for hashing guest IP addresses (never stored in plain form). */
  GUEST_HASH_SECRET: z.string().min(16, "GUEST_HASH_SECRET must be at least 16 characters"),
  /** Trust X-Forwarded-For only behind a known reverse proxy. */
  TRUST_PROXY: z.enum(["0", "1"]).default("0").transform((v) => v === "1"),
});

export type Config = z.infer<typeof schema>;
let cached: Config | null = null;

export function config(): Config {
  if (!cached) {
    const parsed = schema.safeParse(process.env);
    if (!parsed.success) {
      throw new Error("Analyzer configuration is invalid: " + parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    }
    cached = parsed.data;
  }
  return cached;
}
