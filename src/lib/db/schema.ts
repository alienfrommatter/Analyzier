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
  plan: varchar("plan", { length: 16 }).notNull().default("free"),
  planSource: varchar("plan_source", { length: 32 }).notNull().default("analyzer"),
  portalPackage: varchar("portal_package", { length: 64 }),
  planExpiresAt: ts("plan_expires_at"),
  widgetActivatedAt: ts("widget_activated_at"),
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
    /** manual | api | auto_first */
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

export type Account = typeof accounts.$inferSelect;
export type Site = typeof sites.$inferSelect;
export type Scan = typeof scans.$inferSelect;
export type Watch = typeof watches.$inferSelect;
export type WatchEvent = typeof watchEvents.$inferSelect;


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
