/**
 * Database tables for website grading (PostgreSQL via Drizzle).
 * Mirrors the PHP grader tables so data can be moved across one-to-one.
 *
 * Used by: lib/service/store.ts (the only module that queries these).
 * Security: every client-triggered read in store.ts is scoped by account_id.
 */
import { bigserial, bigint, boolean, index, integer, jsonb, pgTable, primaryKey, timestamp, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export const accounts = pgTable("grader_accounts", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  /** "org:<core org id>" for portal businesses, "standalone:..." for the public scanner. */
  externalRef: varchar("external_ref", { length: 191 }).notNull().unique(),
  kind: varchar("kind", { length: 16 }).notNull().default("individual"),
  source: varchar("source", { length: 32 }).notNull().default("standalone"),
  displayName: varchar("display_name", { length: 191 }),
  /** Signed-in people only (from Core at sign-in): where Website Watch alerts go via Communications. */
  contactEmail: varchar("contact_email", { length: 254 }),
  plan: varchar("plan", { length: 16 }).notNull().default("free"),
  planSource: varchar("plan_source", { length: 32 }).notNull().default("analyzer"),
  portalPackage: varchar("portal_package", { length: 64 }),
  planExpiresAt: ts("plan_expires_at"),
  widgetActivatedAt: ts("widget_activated_at"),
  /**
   * Checks that used up the free allowance and were later deleted by the
   * retention clean-up (DECISION-008 §2.13). Added to the count so that
   * deleting old results never hands back free checks.
   */
  expiredCountedScans: integer("expired_counted_scans").notNull().default(0),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const sites = pgTable(
  "grader_sites",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    accountId: bigint("account_id", { mode: "number" }).notNull().references(() => accounts.id, { onDelete: "cascade" }),
    url: varchar("url", { length: 2048 }).notNull(),
    host: varchar("host", { length: 255 }).notNull(),
    createdVia: varchar("created_via", { length: 32 }).notNull().default("manual"),
    externalSiteRef: varchar("external_site_ref", { length: 191 }),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("uq_gsites_account_host").on(t.accountId, t.host)],
);

export const scans = pgTable(
  "grader_scans",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    siteId: bigint("site_id", { mode: "number" }).notNull().references(() => sites.id, { onDelete: "cascade" }),
    accountId: bigint("account_id", { mode: "number" }).notNull().references(() => accounts.id, { onDelete: "cascade" }),
    /** manual | api | auto_first | auto_publish */
    trigger: varchar("scan_trigger", { length: 16 }).notNull(),
    countsTowardLimit: boolean("counts_toward_limit").notNull().default(true),
    planAtScan: varchar("plan_at_scan", { length: 16 }).notNull(),
    /**
     * queued | running | done | partial | failed | blocked | timed_out
     * (blueprint 14 §7.2). "partial": the site opened but a module such as
     * Google PageSpeed did not return, so coverage is incomplete.
     */
    status: varchar("status", { length: 16 }).notNull(),
    /** Address as requested (the site row holds the final address). */
    requestedUrl: varchar("requested_url", { length: 2048 }),
    /** Who asked: "user", "service:client-portal", "service:awen", "guest"... (provenance). */
    requestedBy: varchar("requested_by", { length: 64 }),
    /** Grading rules version used, so old results are never re-read under new rules. */
    rulesVersion: varchar("rules_version", { length: 16 }),
    /** Unguessable id for public (guest) result links. */
    publicToken: uuid("public_token").notNull().defaultRandom().unique(),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
    points: integer("points"),
    grade: varchar("grade", { length: 4 }),
    report: jsonb("report"),
    error: varchar("error", { length: 500 }),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("idx_gscans_account").on(t.accountId, t.createdAt), index("idx_gscans_site").on(t.siteId, t.createdAt)],
);

export const watches = pgTable(
  "grader_watch",
  {
    siteId: bigint("site_id", { mode: "number" }).primaryKey().references(() => sites.id, { onDelete: "cascade" }),
    enabled: boolean("enabled").notNull().default(false),
    frequency: varchar("frequency", { length: 16 }).notNull().default("daily"),
    nextRunAt: ts("next_run_at"),
    lastRunAt: ts("last_run_at"),
    lastStatus: varchar("last_status", { length: 16 }),
    baseline: jsonb("baseline"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [index("idx_gwatch_due").on(t.enabled, t.nextRunAt)],
);

export const watchEvents = pgTable(
  "grader_watch_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    siteId: bigint("site_id", { mode: "number" }).notNull().references(() => sites.id, { onDelete: "cascade" }),
    kind: varchar("kind", { length: 24 }).notNull(),
    severity: varchar("severity", { length: 16 }).notNull(),
    url: varchar("url", { length: 2048 }),
    message: varchar("message", { length: 500 }).notNull(),
    details: jsonb("details"),
    createdAt: ts("created_at").notNull().defaultNow(),
    acknowledgedAt: ts("acknowledged_at"),
  },
  (t) => [index("idx_gevents_site").on(t.siteId, t.createdAt)],
);

/**
 * Findings (blueprint 14 §9): one row per problem a check found on a site,
 * kept across scans so staff can see what is open, fixed, or came back.
 * The scan reports stay untouched (a rescan never rewrites old evidence);
 * this table only links them up. Key: (site, check id).
 *
 * status: open | resolved | reopened
 *   resolved only when a later full scan ran the same check and it passed
 *   (blueprint 14 §6.8: an inconclusive check is never treated as fixed).
 */
export const findings = pgTable(
  "grader_findings",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    accountId: bigint("account_id", { mode: "number" }).notNull().references(() => accounts.id, { onDelete: "cascade" }),
    siteId: bigint("site_id", { mode: "number" }).notNull().references(() => sites.id, { onDelete: "cascade" }),
    checkId: varchar("check_id", { length: 64 }).notNull(),
    area: varchar("area", { length: 32 }).notNull(),
    label: varchar("label", { length: 191 }).notNull(),
    /** Current severity: critical | high | medium | low. */
    severity: varchar("severity", { length: 16 }).notNull(),
    status: varchar("status", { length: 16 }).notNull().default("open"),
    firstScanId: bigint("first_scan_id", { mode: "number" }).notNull(),
    lastSeenScanId: bigint("last_seen_scan_id", { mode: "number" }).notNull(),
    resolvedScanId: bigint("resolved_scan_id", { mode: "number" }),
    /** Rules version of the scan that last saw it (provenance). */
    rulesVersion: varchar("rules_version", { length: 16 }).notNull(),
    /** Pages checked by the scan that last saw it: a smaller later scan cannot resolve it. */
    scopePages: integer("scope_pages").notNull().default(1),
    timesSeen: integer("times_seen").notNull().default(1),
    timesReopened: integer("times_reopened").notNull().default(0),
    firstSeenAt: ts("first_seen_at").notNull(),
    lastSeenAt: ts("last_seen_at").notNull(),
    resolvedAt: ts("resolved_at"),
    /** CRM owns the work (blueprint 14 §13): the CRM task made from this finding, if any. */
    crmTaskId: varchar("crm_task_id", { length: 64 }),
    /** null | creating | linked: "creating" claims the finding so a repeat never makes a second task. */
    crmTaskState: varchar("crm_task_state", { length: 16 }),
    crmTaskAt: ts("crm_task_at"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("uq_gfindings_site_check").on(t.siteId, t.checkId),
    index("idx_gfindings_status").on(t.status, t.severity, t.lastSeenAt),
    index("idx_gfindings_account").on(t.accountId, t.lastSeenAt),
  ],
);

/** Each change in a finding's life, with the scan that showed it (verification history). */
export const findingEvents = pgTable(
  "grader_finding_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    findingId: bigint("finding_id", { mode: "number" }).notNull().references(() => findings.id, { onDelete: "cascade" }),
    accountId: bigint("account_id", { mode: "number" }).notNull().references(() => accounts.id, { onDelete: "cascade" }),
    scanId: bigint("scan_id", { mode: "number" }).notNull(),
    /** opened | worse | better | resolved | reopened */
    kind: varchar("kind", { length: 16 }).notNull(),
    severity: varchar("severity", { length: 16 }).notNull(),
    rulesVersion: varchar("rules_version", { length: 16 }).notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("idx_gfevents_finding").on(t.findingId, t.createdAt)],
);

export type Account = typeof accounts.$inferSelect;
export type Site = typeof sites.$inferSelect;
export type Scan = typeof scans.$inferSelect;
export type Watch = typeof watches.$inferSelect;
export type WatchEvent = typeof watchEvents.$inferSelect;
export type Finding = typeof findings.$inferSelect;
export type FindingEvent = typeof findingEvents.$inferSelect;


/** Who did what, when, with before/after (Stack Standard §4.10). */
export const auditLog = pgTable(
  "grader_audit_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    accountId: bigint("account_id", { mode: "number" }),
    actor: varchar("actor", { length: 96 }).notNull(),
    action: varchar("action", { length: 48 }).notNull(),
    target: varchar("target", { length: 191 }),
    before: jsonb("before"),
    after: jsonb("after"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("idx_gaudit_account").on(t.accountId, t.createdAt)],
);

/** Fixed-window counters for rate limits, shared by every server instance. */
export const rateLimits = pgTable(
  "grader_rate_limits",
  {
    bucket: varchar("bucket", { length: 191 }).notNull(),
    windowStart: ts("window_start").notNull(),
    hits: integer("hits").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.bucket, t.windowStart] })],
);
