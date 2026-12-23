/**
 * Apply the database migrations in ./drizzle (production: dist/migrate.mjs).
 *
 * Run it with the MIGRATION account, never the app account (Stack Standard
 * §3.3): DATABASE_URL=<migrate account> node dist/migrate.mjs
 * It records progress in drizzle.__drizzle_migrations, the same table
 * `drizzle-kit migrate` uses, so the two can be mixed.
 * An advisory lock means two copies started at once run one after the other.
 *
 * Used by: package.json "db:migrate:prod", the "migrate" service in compose.yaml.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

const LOCK = 0x616e6c7a; // "anlz"

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Set DATABASE_URL to the migration account.");
  const client = new pg.Client({ connectionString: url, application_name: "analyzer-migrate" });
  await client.connect();
  try {
    const { rows } = await client.query<{ rolname: string }>("select current_user as rolname");
    console.info(`[migrate] connected as ${rows[0]?.rolname}`);
    await client.query("select pg_advisory_lock($1)", [LOCK]);
    await migrate(drizzle(client), { migrationsFolder: process.env.MIGRATIONS_DIR ?? "./drizzle" });
    console.info("[migrate] database is up to date");
  } finally {
    await client.query("select pg_advisory_unlock($1)", [LOCK]).catch(() => undefined);
    await client.end();
  }
}

main().catch((e) => {
  console.error("[migrate] failed:", (e as Error).message);
  process.exit(1);
});
