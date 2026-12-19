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

let cached: Db | null = null;

export function getDb(url: string): Db {
  if (!cached) {
    const pool = new Pool({ connectionString: url, max: 10 });
    cached = drizzle(pool, { schema }) as unknown as Db;
  }
  return cached;
}
