/**
 * Database connection. One pg Pool per server process, created on first use.
 *
 * Used by: lib/server/services.ts. Tests use PGlite instead (tests/helpers.ts),
 * which is why services take the `Db` type rather than this module.
 * Security: DATABASE_URL comes from the environment only, never from code.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import * as schema from "./schema";

/** Any Drizzle Postgres database with our schema (node-postgres or PGlite). */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

export interface Dbs {
  /** Trusted internal work (worker, Website Watch, finding the account): app.scope = system. */
  system: Db;
  /** Customer-facing work: no scope by default (sees nothing) until GraderStore.forAccount sets one. */
  tenant: Db;
}

let cached: Dbs | null = null;

/**
 * Two small pools on the same database account. Row-level security
 * (drizzle/0001) decides what each can see; the account must NOT be a
 * superuser, or PostgreSQL skips row-level security entirely.
 */
export function getDbs(url: string): Dbs {
  if (!cached) {
    // Set at connection start-up, so every query on these connections has it (no race).
    const systemPool = new Pool({ connectionString: url, max: 6, options: "-c app.scope=system" });
    const tenantPool = new Pool({ connectionString: url, max: 10 });
    cached = {
      system: drizzle(systemPool, { schema }) as unknown as Db,
      tenant: drizzle(tenantPool, { schema }) as unknown as Db,
    };
  }
  return cached;
}
